#include "hash.hpp"
#include <algorithm>
#include <atomic>
#include <exception>
#include <limits>
#include <mutex>
#include <numeric>
#include <thread>

namespace neige {
namespace {
struct Sha256Algorithm {
    BCRYPT_ALG_HANDLE handle = nullptr;
    Sha256Algorithm() {
        require(BCryptOpenAlgorithmProvider(&handle, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0,
                "Cannot open SHA256 provider");
    }
    ~Sha256Algorithm() {
        if (handle) BCryptCloseAlgorithmProvider(handle, 0);
    }
};

BCRYPT_ALG_HANDLE sharedSha256Algorithm() {
    static Sha256Algorithm algorithm;
    return algorithm.handle;
}

class Sha256 {
    BCRYPT_HASH_HANDLE hash = nullptr;
public:
    Sha256() {
        require(BCryptCreateHash(sharedSha256Algorithm(), &hash, nullptr, 0, nullptr, 0, 0) == 0,
                "Cannot create SHA256 hash");
    }
    ~Sha256() {
        if (hash) BCryptDestroyHash(hash);
    }
    void add(const void *bytes, ULONG size) {
        require(BCryptHashData(hash, static_cast<PUCHAR>(const_cast<void *>(bytes)), size, 0) == 0,
                "Cannot hash data");
    }
    std::string finish() {
        unsigned char digest[32]{};
        require(BCryptFinishHash(hash, digest, sizeof(digest), 0) == 0, "Cannot finish SHA256");
        const char *hex = "0123456789ABCDEF";
        std::string result;
        result.reserve(64);
        for (auto byte : digest) {
            result += hex[byte >> 4];
            result += hex[byte & 15];
        }
        return result;
    }
};
} // namespace

std::string sha256Text(const std::string &text) {
    Sha256 hash;
    require(text.size() <= std::numeric_limits<ULONG>::max(), "Hash input too large");
    hash.add(text.data(), static_cast<ULONG>(text.size()));
    return hash.finish();
}

std::string sha256File(const std::filesystem::path &path) {
    Handle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                            FILE_FLAG_SEQUENTIAL_SCAN | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    require(file.h != INVALID_HANDLE_VALUE, "Fichier du programme manquant ou inaccessible");
    FILE_ATTRIBUTE_TAG_INFO attributes{};
    require(GetFileInformationByHandleEx(file.h, FileAttributeTagInfo, &attributes, sizeof(attributes)) &&
                !(attributes.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)),
            "Lien ou fichier du programme invalide");
    Sha256 hash;
    thread_local Bytes buffer(1024 * 1024);
    DWORD got = 0;
    for (;;) {
        require(ReadFile(file.h, buffer.data(), static_cast<DWORD>(buffer.size()), &got, nullptr) != 0,
                "Cannot read file for SHA256");
        if (!got) break;
        hash.add(buffer.data(), got);
    }
    return hash.finish();
}

std::vector<std::string> sha256FilesParallel(const std::vector<std::filesystem::path> &paths) {
    std::vector<std::string> results(paths.size());
    if (paths.empty()) return results;
    if (paths.size() == 1) {
        results[0] = sha256File(paths[0]);
        return results;
    }
    // Initialiser le fournisseur CNG avant le lancement des threads.
    (void)sharedSha256Algorithm();

    // Traiter les fichiers les plus volumineux en premier pour equilibrer les threads.
    std::vector<std::pair<uint64_t, size_t>> order;
    order.reserve(paths.size());
    for (size_t i = 0; i < paths.size(); ++i) {
        std::error_code ec;
        const auto size = std::filesystem::file_size(paths[i], ec);
        order.emplace_back(ec ? 0u : size, i);
    }
    std::sort(order.begin(), order.end(), [](const auto &a, const auto &b) { return a.first > b.first; });

    const unsigned hw = std::thread::hardware_concurrency();
    const size_t workers = std::min<size_t>(std::clamp<size_t>(hw ? hw : 4u, 2u, 8u), paths.size());
    std::atomic<size_t> cursor{0};
    std::atomic<bool> failed{false};
    std::mutex errorMutex;
    std::exception_ptr firstError;

    std::vector<std::thread> threads;
    threads.reserve(workers);
    for (size_t w = 0; w < workers; ++w) {
        threads.emplace_back([&] {
            for (;;) {
                if (failed.load(std::memory_order_relaxed)) return;
                const size_t pos = cursor.fetch_add(1, std::memory_order_relaxed);
                if (pos >= order.size()) return;
                const size_t index = order[pos].second;
                try {
                    results[index] = sha256File(paths[index]);
                } catch (...) {
                    std::lock_guard<std::mutex> lock(errorMutex);
                    if (!firstError) firstError = std::current_exception();
                    failed.store(true, std::memory_order_relaxed);
                    return;
                }
            }
        });
    }
    for (auto &t : threads) t.join();
    if (firstError) std::rethrow_exception(firstError);
    return results;
}
} // namespace neige
