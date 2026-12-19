#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <shellapi.h>
#include <shlobj.h>
#include <algorithm>
#include <filesystem>
#include <string>
#include <vector>

namespace {
bool isPlainDirectory(const std::filesystem::path &directory) {
    const DWORD attrs = GetFileAttributesW(directory.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES &&
           (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
           (attrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0;
}

bool isInstalledLocation(const std::filesystem::path &root) {
    const auto uninstaller = root / L"Uninstall.exe";
    const DWORD uninstAttrs = GetFileAttributesW(uninstaller.c_str());
    if (uninstAttrs == INVALID_FILE_ATTRIBUTES ||
        (uninstAttrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0)
        return false;
    PWSTR programFiles = nullptr;
    if (FAILED(SHGetKnownFolderPath(FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, nullptr, &programFiles)) || !programFiles)
        return false;
    const auto expected = (std::filesystem::path(programFiles) / L"MyNEIGE").lexically_normal();
    CoTaskMemFree(programFiles);
    auto normalize = [](std::wstring value) {
        while (value.size() > 3 && (value.back() == L'\\' || value.back() == L'/'))
            value.pop_back();
        return value;
    };
    const auto actualStr = normalize(root.lexically_normal().wstring());
    const auto expectedStr = normalize(expected.wstring());
    return CompareStringOrdinal(actualStr.c_str(), -1, expectedStr.c_str(), -1, TRUE) == CSTR_EQUAL;
}

bool validSetupFilename(const std::string &name) {
    static const std::string prefix = "MyNEIGE-";
    static const std::string suffix = "-win-x64-setup.exe";
    if (name.size() <= prefix.size() + suffix.size() || name.size() > 128)
        return false;
    if (name.rfind(prefix, 0) != 0 ||
        name.compare(name.size() - suffix.size(), suffix.size(), suffix) != 0)
        return false;
    if (name.find("..") != std::string::npos)
        return false;
    for (unsigned char c : name) {
        const bool ok = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') ||
                        (c >= 'a' && c <= 'z') || c == '.' || c == '-' || c == '_';
        if (!ok) return false;
    }
    return true;
}

bool validSha256Hex(const std::string &value) {
    if (value.size() != 64) return false;
    for (unsigned char c : value) {
        const bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
        if (!hex) return false;
    }
    return true;
}

std::string toLowerAscii(std::string value) {
    for (char &c : value) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return value;
}

bool constantTimeEqual(const std::string &a, const std::string &b) {
    if (a.size() != b.size()) return false;
    unsigned diff = 0;
    for (size_t i = 0; i < a.size(); ++i)
        diff |= static_cast<unsigned char>(a[i]) ^ static_cast<unsigned char>(b[i]);
    return diff == 0;
}

bool sha256RegularFile(const std::filesystem::path &path, std::string &outHex) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                              FILE_FLAG_SEQUENTIAL_SCAN | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    struct CloseFile {
        HANDLE h;
        ~CloseFile() { if (h != INVALID_HANDLE_VALUE) CloseHandle(h); }
    } fileGuard{file};

    FILE_ATTRIBUTE_TAG_INFO tagInfo{};
    if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &tagInfo, sizeof(tagInfo)) ||
        (tagInfo.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0)
        return false;

    BCRYPT_ALG_HANDLE alg = nullptr;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0)
        return false;
    struct CloseAlg {
        BCRYPT_ALG_HANDLE h;
        ~CloseAlg() { if (h) BCryptCloseAlgorithmProvider(h, 0); }
    } algGuard{alg};

    BCRYPT_HASH_HANDLE hash = nullptr;
    if (BCryptCreateHash(alg, &hash, nullptr, 0, nullptr, 0, 0) != 0)
        return false;
    struct CloseHash {
        BCRYPT_HASH_HANDLE h;
        ~CloseHash() { if (h) BCryptDestroyHash(h); }
    } hashGuard{hash};

    std::vector<unsigned char> buffer(256 * 1024);
    DWORD got = 0;
    for (;;) {
        if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &got, nullptr))
            return false;
        if (got == 0) break;
        if (BCryptHashData(hash, buffer.data(), got, 0) != 0)
            return false;
    }
    unsigned char digest[32]{};
    if (BCryptFinishHash(hash, digest, sizeof(digest), 0) != 0)
        return false;
    static const char *hex = "0123456789abcdef";
    outHex.clear();
    outHex.reserve(64);
    for (unsigned char byte : digest) {
        outHex += hex[byte >> 4];
        outHex += hex[byte & 15];
    }
    return true;
}

void tryLaunchPendingUpdate(const std::filesystem::path &root, const std::filesystem::path &localAppData) {
    if (!isInstalledLocation(root)) return;
    const auto appData = localAppData / L"MyNEIGE";
    const auto updatesDir = appData / L"updates";
    if (!isPlainDirectory(appData) || !isPlainDirectory(updatesDir)) return;

    const auto descriptor = updatesDir / L"pending-install.txt";
    HANDLE file = CreateFileW(descriptor.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                              FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;

    FILE_ATTRIBUTE_TAG_INFO tagInfo{};
    char raw[513]{};
    DWORD got = 0;
    const bool validHandle =
        GetFileInformationByHandleEx(file, FileAttributeTagInfo, &tagInfo, sizeof(tagInfo)) != 0 &&
        (tagInfo.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) == 0 &&
        ReadFile(file, raw, 512, &got, nullptr) != 0;
    CloseHandle(file);
    // Consommer immédiatement le descripteur pour empêcher toute relance ultérieure.
    DeleteFileW(descriptor.c_str());

    if (!validHandle || got == 0 || got >= 512) {
        MessageBoxW(nullptr, L"Descripteur de mise à jour invalide. L'installateur n'a pas été lancé.",
                    L"MyNEIGE", MB_OK | MB_ICONERROR);
        return;
    }

    std::string content(raw, got);
    std::vector<std::string> lines;
    size_t start = 0;
    while (start < content.size()) {
        size_t end = content.find('\n', start);
        if (end == std::string::npos) end = content.size();
        std::string line = content.substr(start, end - start);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (!line.empty()) lines.push_back(std::move(line));
        start = end + 1;
    }

    if (lines.size() != 2 || !validSetupFilename(lines[0]) || !validSha256Hex(lines[1])) {
        MessageBoxW(nullptr, L"Descripteur de mise à jour invalide. L'installateur n'a pas été lancé.",
                    L"MyNEIGE", MB_OK | MB_ICONERROR);
        return;
    }

    const std::wstring wideName(lines[0].begin(), lines[0].end());
    const auto installer = updatesDir / wideName;
    const auto expectedHash = toLowerAscii(lines[1]);
    std::string actualHash;
    if (!sha256RegularFile(installer, actualHash) || !constantTimeEqual(actualHash, expectedHash)) {
        MessageBoxW(nullptr,
                    L"La vérification d'intégrité SHA-256 de la mise à jour a échoué. L'installateur n'a pas été lancé.",
                    L"MyNEIGE", MB_OK | MB_ICONERROR);
        return;
    }

    const auto launched = reinterpret_cast<INT_PTR>(
        ShellExecuteW(nullptr, L"open", installer.c_str(), nullptr, updatesDir.c_str(), SW_SHOWNORMAL));
    if (launched <= 32) {
        const DWORD lastError = GetLastError();
        if (launched != SE_ERR_ACCESSDENIED && lastError != ERROR_CANCELLED) {
            const auto message = L"Impossible de lancer l'installateur automatiquement.\nVous pouvez le lancer manuellement ici :\n" +
                                 installer.wstring();
            MessageBoxW(nullptr, message.c_str(), L"MyNEIGE", MB_OK | MB_ICONWARNING);
        }
    }
}
} // namespace

// PowerShell is the Windows inbox orchestrator; only the controller is elevated.
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    int argc = 0;
    auto argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) return 1;
    std::wstring mode;
    if (argc == 2) {
        const std::wstring argument = argv[1];
        if (argument == L"--check") mode = L" -CheckOnly";
        else if (argument == L"--browser-test") mode = L" -BrowserTest";
        else if (argument == L"--forget-credentials") mode = L" -ForgetCredentials";
        else if (argument == L"--reset-user-data") mode = L" -ResetUserData";
        else argc = 0;
    }
    LocalFree(argv);
    if (argc < 1 || argc > 2) {
        MessageBoxW(nullptr, L"Option de lancement inconnue.", L"MyNEIGE", MB_OK | MB_ICONERROR);
        return 2;
    }
    // Shared with NSIS so replacement/removal cannot race an active launcher.
    const auto mutex = CreateMutexW(nullptr, TRUE, L"Global\\MyNEIGE-Desktop-v1");
    const auto mutexError = GetLastError();
    if (!mutex || mutexError == ERROR_ALREADY_EXISTS) {
        if (mutex) CloseHandle(mutex);
        MessageBoxW(nullptr, L"MyNEIGE ou son installateur est déjà en cours. Fermez-le avant de réessayer.",
                    L"MyNEIGE", MB_OK | MB_ICONINFORMATION);
        return 3;
    }
    wchar_t executable[32768]{}, system[32768]{};
    const auto imageLength = GetModuleFileNameW(nullptr, executable, 32768);
    const auto systemLength = GetSystemDirectoryW(system, 32768);
    if (!imageLength || imageLength >= 32768 || !systemLength || systemLength >= 32768) {
        CloseHandle(mutex);
        return 1;
    }
    const auto root = std::filesystem::path(executable).parent_path();
    const auto powershell = std::filesystem::path(system) / L"WindowsPowerShell/v1.0/powershell.exe";
    const auto script = root / L"scripts/launch-distribution.ps1";
    std::wstring command = L"\"" + powershell.wstring() + L"\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" +
                           script.wstring() + L"\"" + mode;
    STARTUPINFOW info{};
    info.cb = sizeof(info);
    PWSTR local = nullptr;
    HANDLE output = INVALID_HANDLE_VALUE, input = INVALID_HANDLE_VALUE;
    std::filesystem::path localAppData;
    std::filesystem::path bootstrap;
    SECURITY_ATTRIBUTES inheritance{sizeof(inheritance), nullptr, TRUE};
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, nullptr, &local)) && local) {
        localAppData = std::filesystem::path(local);
        CoTaskMemFree(local);
        bootstrap = localAppData / L"MyNEIGE/logs";
        std::error_code error;
        std::filesystem::create_directories(bootstrap, error);
        bootstrap /= L"launcher-" + std::to_wstring(GetCurrentProcessId()) + L".txt";
        output = CreateFileW(bootstrap.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_DELETE,
                             &inheritance, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    }
    input = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritance,
                        OPEN_EXISTING, 0, nullptr);
    if (output != INVALID_HANDLE_VALUE && input != INVALID_HANDLE_VALUE) {
        info.dwFlags = STARTF_USESTDHANDLES;
        info.hStdInput = input;
        info.hStdOutput = output;
        info.hStdError = output;
    }
    PROCESS_INFORMATION process{};
    // PowerShell 7 can export its module path to native children. Windows
    // PowerShell must rebuild its own inbox module paths (e.g. Get-FileHash).
    SetEnvironmentVariableW(L"PSModulePath", nullptr);
    const auto started = CreateProcessW(powershell.c_str(), command.data(), nullptr, nullptr, TRUE,
                                        CREATE_NO_WINDOW, nullptr, root.c_str(), &info, &process);
    DWORD code = 1;
    if (started) {
        CloseHandle(process.hThread);
        WaitForSingleObject(process.hProcess, INFINITE);
        GetExitCodeProcess(process.hProcess, &code);
        CloseHandle(process.hProcess);
    } else {
        MessageBoxW(nullptr, L"Impossible de démarrer MyNEIGE. Vérifiez que tous les fichiers ont été extraits et que Windows PowerShell est disponible.",
                    L"MyNEIGE", MB_OK | MB_ICONERROR);
    }
    if (output != INVALID_HANDLE_VALUE) CloseHandle(output);
    if (input != INVALID_HANDLE_VALUE) CloseHandle(input);
    std::error_code logError;
    if (code == 1 && mode != L" -CheckOnly" && !bootstrap.empty() &&
        std::filesystem::file_size(bootstrap, logError) > 0 && !logError) {
        const auto message = L"Le démarrage a échoué. Diagnostic :\n" + bootstrap.wstring();
        MessageBoxW(nullptr, message.c_str(), L"MyNEIGE", MB_OK | MB_ICONERROR);
    }
    CloseHandle(mutex);
    if (code == 0 && mode.empty() && !localAppData.empty())
        tryLaunchPendingUpdate(root, localAppData);
    return static_cast<int>(code);
}
