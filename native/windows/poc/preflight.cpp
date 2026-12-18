#include "startup.hpp"
#include <setupapi.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <cstddef>
#include <cwctype>

namespace neige {
namespace {
std::wstring lowerWide(std::wstring value) {
    for (auto &c : value) c = static_cast<wchar_t>(towlower(c));
    return value;
}
std::wstring envVar(const wchar_t *name) {
    DWORD needed = GetEnvironmentVariableW(name, nullptr, 0);
    if (!needed) return {};
    std::wstring value(needed, L'\0');
    DWORD got = GetEnvironmentVariableW(name, value.data(), needed);
    if (!got || got >= needed) return {};
    value.resize(got);
    return value;
}
std::wstring readRegistryString(HKEY key, const wchar_t *name) {
    DWORD type = 0, bytes = 0;
    if (RegQueryValueExW(key, name, nullptr, &type, nullptr, &bytes) != ERROR_SUCCESS ||
        (type != REG_SZ && type != REG_EXPAND_SZ) || bytes < sizeof(wchar_t) || bytes > 65536)
        return {};
    std::wstring value(bytes / sizeof(wchar_t), L'\0');
    if (RegQueryValueExW(key, name, nullptr, &type, reinterpret_cast<LPBYTE>(value.data()), &bytes) != ERROR_SUCCESS)
        return {};
    while (!value.empty() && value.back() == L'\0') value.pop_back();
    return value;
}
std::string sanitizeProbeMessage(std::string message) {
    for (char &c : message) {
        const unsigned char u = static_cast<unsigned char>(c);
        if (u < 32 || u == 127) c = ' ';
    }
    message = trim(message);
    if (message.size() > 250) message.resize(250);
    return message;
}
} // namespace

std::string nativeArchitectureName(uint16_t machine) {
    switch (machine) {
    case 0x8664: return "X64";
    case 0xAA64: return "Arm64";
    default: throw std::runtime_error("MyNEIGE requiert Windows x64 ou ARM64.");
    }
}

uint16_t detectNativeArchitectureMachine() {
    using IsWow64Process2Fn = BOOL(WINAPI *)(HANDLE, USHORT *, USHORT *);
    HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
    require(kernel != nullptr, "kernel32.dll indisponible");
    auto fn = reinterpret_cast<IsWow64Process2Fn>(GetProcAddress(kernel, "IsWow64Process2"));
    require(fn != nullptr, "IsWow64Process2 indisponible");
    USHORT processMachine = 0, nativeMachine = 0;
    require(fn(GetCurrentProcess(), &processMachine, &nativeMachine) != 0,
            "Impossible de detecter l'architecture native Windows");
    (void)nativeArchitectureName(nativeMachine);
    return nativeMachine;
}

uint16_t peMachine(const std::filesystem::path &path) {
    Handle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
    require(file.h != INVALID_HANDLE_VALUE, "Executable PE inaccessible");
    LARGE_INTEGER fileSize{};
    require(GetFileSizeEx(file.h, &fileSize) != 0 && fileSize.QuadPart >= 64, "Executable PE invalide");
    unsigned char dos[64]{};
    DWORD got = 0;
    require(ReadFile(file.h, dos, sizeof(dos), &got, nullptr) != 0 && got == sizeof(dos), "Lecture PE echouee");
    const uint16_t mz = static_cast<uint16_t>(dos[0]) | (static_cast<uint16_t>(dos[1]) << 8);
    require(mz == 0x5A4D, "Executable PE invalide");
    int32_t offset = 0;
    std::memcpy(&offset, dos + 0x3c, sizeof(offset));
    require(offset >= 64 && static_cast<int64_t>(offset) <= fileSize.QuadPart - 24, "Entete PE invalide");
    LARGE_INTEGER position{};
    position.QuadPart = offset;
    require(SetFilePointerEx(file.h, position, nullptr, FILE_BEGIN) != 0, "Positionnement PE echoue");
    unsigned char header[6]{};
    require(ReadFile(file.h, header, sizeof(header), &got, nullptr) != 0 && got == sizeof(header),
            "Lecture signature PE echouee");
    uint32_t signature = 0;
    std::memcpy(&signature, header, sizeof(signature));
    require(signature == 0x00004550, "Signature PE invalide");
    uint16_t machine = 0;
    std::memcpy(&machine, header + 4, sizeof(machine));
    return machine;
}

bool isTapHardwareId(const std::wstring &id) {
    return _wcsicmp(id.c_str(), L"tap0901") == 0 || _wcsicmp(id.c_str(), L"root\\tap0901") == 0;
}

static std::wstring findTapDriverInInf(const std::wstring *singleInfPath) {
    GUID net = {0x4d36e972, 0xe325, 0x11ce, {0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18}};
    HDEVINFO set = SetupDiCreateDeviceInfoList(&net, nullptr);
    require(set != INVALID_HANDLE_VALUE, "Cannot create SetupAPI device info list");
    struct DeviceListGuard {
        HDEVINFO set;
        bool built = false;
        ~DeviceListGuard() {
            if (built) SetupDiDestroyDriverInfoList(set, nullptr, SPDIT_CLASSDRIVER);
            SetupDiDestroyDeviceInfoList(set);
        }
    } guard{set, false};
    if (singleInfPath) {
        if (singleInfPath->size() >= MAX_PATH) return {};
        SP_DEVINSTALL_PARAMS_W params{};
        params.cbSize = sizeof(params);
        if (!SetupDiGetDeviceInstallParamsW(set, nullptr, &params)) return {};
        params.Flags |= DI_ENUMSINGLEINF;
        if (wcscpy_s(params.DriverPath, singleInfPath->c_str()) != 0) return {};
        if (!SetupDiSetDeviceInstallParamsW(set, nullptr, &params)) return {};
    }
    if (!SetupDiBuildDriverInfoList(set, nullptr, SPDIT_CLASSDRIVER)) {
        if (singleInfPath) return {};
        wincheck(GetLastError(), "Cannot build network class driver list");
    }
    guard.built = true;

    std::vector<BYTE> buffer(std::max<size_t>(sizeof(SP_DRVINFO_DETAIL_DATA_W), 4096));
    constexpr size_t hardwareOffset = offsetof(SP_DRVINFO_DETAIL_DATA_W, HardwareID);
    for (DWORD index = 0;; ++index) {
        SP_DRVINFO_DATA_W info{};
        info.cbSize = sizeof(info);
        if (!SetupDiEnumDriverInfoW(set, nullptr, SPDIT_CLASSDRIVER, index, &info)) {
            const DWORD error = GetLastError();
            if (error == ERROR_NO_MORE_ITEMS) return {};
            if (singleInfPath) return {};
            wincheck(error, "Enumerate network drivers");
        }
        auto *detail = reinterpret_cast<SP_DRVINFO_DETAIL_DATA_W *>(buffer.data());
        detail->cbSize = sizeof(SP_DRVINFO_DETAIL_DATA_W);
        DWORD required = 0;
        if (!SetupDiGetDriverInfoDetailW(set, nullptr, &info, detail, static_cast<DWORD>(buffer.size()), &required)) {
            const DWORD error = GetLastError();
            if (error != ERROR_INSUFFICIENT_BUFFER) {
                if (singleInfPath) return {};
                wincheck(error, "Read network driver detail");
            }
            require(required >= hardwareOffset + sizeof(wchar_t) && required <= 1048576,
                    "Invalid network driver metadata");
            buffer.resize(std::max<size_t>(required, sizeof(SP_DRVINFO_DETAIL_DATA_W)));
            detail = reinterpret_cast<SP_DRVINFO_DETAIL_DATA_W *>(buffer.data());
            detail->cbSize = sizeof(SP_DRVINFO_DETAIL_DATA_W);
            require(SetupDiGetDriverInfoDetailW(set, nullptr, &info, detail, static_cast<DWORD>(buffer.size()),
                                                &required) != 0,
                    "Read resized network driver detail");
        }
        if (required <= hardwareOffset) continue;
        const size_t wcharCount = (required - hardwareOffset) / sizeof(wchar_t);
        const wchar_t *ids = detail->HardwareID;
        size_t pos = 0;
        while (pos < wcharCount) {
            size_t end = pos;
            while (end < wcharCount && ids[end] != L'\0') ++end;
            if (end > pos) {
                std::wstring id(ids + pos, end - pos);
                if (isTapHardwareId(id)) return std::wstring(detail->InfFileName);
            }
            pos = end + 1;
        }
    }
}

static bool bufferContainsTap0901(const unsigned char *data, size_t size) {
    static constexpr char target[7] = {'t', 'a', 'p', '0', '9', '0', '1'};
    auto matchByte = [](unsigned char b, char expected) {
        if (b >= 'A' && b <= 'Z') b = static_cast<unsigned char>(b + ('a' - 'A'));
        return b == static_cast<unsigned char>(expected);
    };
    if (size >= 7) {
        for (size_t i = 0; i + 7 <= size; ++i) {
            bool ok = true;
            for (size_t j = 0; j < 7; ++j) {
                if (!matchByte(data[i + j], target[j])) { ok = false; break; }
            }
            if (ok) return true;
        }
    }
    // Certains fichiers INF peuvent etre encodes en UTF-16LE.
    if (size >= 14) {
        for (size_t i = 0; i + 14 <= size; ++i) {
            bool ok = true;
            for (size_t j = 0; j < 7; ++j) {
                if (!matchByte(data[i + j * 2], target[j]) || data[i + j * 2 + 1] != 0) { ok = false; break; }
            }
            if (ok) return true;
        }
    }
    return false;
}

std::wstring findTapDriverInf() {
    // Chemin rapide en lecture seule : parcourir uniquement les oem*.inf dans Windows\INF
    // pour trouver les candidats mentionnant tap0901, puis les confirmer via SetupAPI (DI_ENUMSINGLEINF).
    wchar_t windowsDir[MAX_PATH]{};
    const UINT dirLen = GetWindowsDirectoryW(windowsDir, MAX_PATH);
    if (dirLen > 0 && dirLen < MAX_PATH) {
        const std::filesystem::path infRoot = std::filesystem::path(windowsDir) / L"INF";
        const std::wstring pattern = (infRoot / L"oem*.inf").wstring();
        WIN32_FIND_DATAW entry{};
        HANDLE finder = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &entry, FindExSearchNameMatch, nullptr,
                                         FIND_FIRST_EX_LARGE_FETCH);
        if (finder != INVALID_HANDLE_VALUE) {
            struct FindGuard {
                HANDLE h;
                ~FindGuard() { FindClose(h); }
            } findGuard{finder};
            std::vector<unsigned char> content;
            do {
                if (entry.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) continue;
                if (entry.nFileSizeHigh != 0 || entry.nFileSizeLow == 0 || entry.nFileSizeLow > 2 * 1024 * 1024)
                    continue;
                const auto fullPath = (infRoot / entry.cFileName).wstring();
                Handle file(CreateFileW(fullPath.c_str(), GENERIC_READ,
                                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                        FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
                if (file.h == INVALID_HANDLE_VALUE) continue;
                content.resize(entry.nFileSizeLow);
                DWORD got = 0;
                if (!ReadFile(file.h, content.data(), entry.nFileSizeLow, &got, nullptr) || got == 0) continue;
                if (!bufferContainsTap0901(content.data(), got)) continue;
                auto confirmed = findTapDriverInInf(&fullPath);
                if (!confirmed.empty()) return confirmed;
            } while (FindNextFileW(finder, &entry));
        }
    }
    // Repli complet SetupAPI si le chemin rapide n'a pas trouve le pilote.
    return findTapDriverInInf(nullptr);
}

void printOpenVpnPreflight() {
    const uint16_t nativeMachine = detectNativeArchitectureMachine();
    const std::string architecture = nativeArchitectureName(nativeMachine);

    std::vector<std::wstring> candidatePaths;
    std::set<std::wstring> seenCandidates;
    auto addCandidate = [&](std::filesystem::path path) {
        if (path.empty()) return;
        path.make_preferred();
        std::wstring text = path.lexically_normal().wstring();
        if (seenCandidates.insert(lowerWide(text)).second) candidatePaths.push_back(std::move(text));
    };

    if (auto pf = envVar(L"ProgramFiles"); !pf.empty()) addCandidate(std::filesystem::path(pf) / L"OpenVPN\\bin\\openvpn.exe");
    if (auto pw = envVar(L"ProgramW6432"); !pw.empty()) addCandidate(std::filesystem::path(pw) / L"OpenVPN\\bin\\openvpn.exe");
    if (auto pf86 = envVar(L"ProgramFiles(x86)"); !pf86.empty())
        addCandidate(std::filesystem::path(pf86) / L"OpenVPN\\bin\\openvpn.exe");

    for (REGSAM view : {KEY_WOW64_64KEY, KEY_WOW64_32KEY}) {
        HKEY config = nullptr;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\OpenVPN", 0, KEY_READ | view, &config) == ERROR_SUCCESS) {
            if (auto exe = readRegistryString(config, L"exe_path"); !exe.empty()) addCandidate(exe);
            if (auto bin = readRegistryString(config, L"bin_dir"); !bin.empty())
                addCandidate(std::filesystem::path(bin) / L"openvpn.exe");
            RegCloseKey(config);
        }
    }

    std::vector<std::wstring> existing, validated, partial;
    std::vector<std::string> probeResults;
    std::vector<std::pair<std::wstring, std::wstring>> registered;

    auto evaluateCandidate = [&](const std::wstring &candidateText) {
        std::filesystem::path candidate(candidateText);
        std::error_code ec;
        if (!std::filesystem::is_regular_file(candidate, ec) || ec) return;
        existing.push_back(candidateText);
        bool archOk = false;
        try {
            archOk = peMachine(candidate) == nativeMachine;
        } catch (...) {
            archOk = false;
        }
        if (!archOk) {
            probeResults.push_back("architecture_moteur_incompatible=true");
            return;
        }
        auto tapctl = candidate.parent_path() / L"tapctl.exe";
        if (!std::filesystem::is_regular_file(tapctl, ec) || ec) {
            try {
                validateOpenVpn(candidate);
                partial.push_back(candidateText);
            } catch (...) {
            }
            return;
        }
        bool tapctlArchOk = false;
        try {
            tapctlArchOk = peMachine(tapctl) == nativeMachine;
        } catch (...) {
            tapctlArchOk = false;
        }
        if (!tapctlArchOk) {
            probeResults.push_back("architecture_tapctl_incompatible=true");
            return;
        }
        try {
            validateOpenVpn(candidate);
            validateOpenVpn(tapctl);
            probeResults.push_back("controle_natif=0 fichier=" + utf8(candidateText) + " resultat=OPENVPN_COMPATIBLE");
            validated.push_back(candidateText);
        } catch (const std::exception &error) {
            probeResults.push_back("controle_natif=1 fichier=" + utf8(candidateText) +
                                   " resultat=" + sanitizeProbeMessage("ERROR: " + std::string(error.what())));
        }
    };

    for (const auto &candidate : candidatePaths) evaluateCandidate(candidate);

    const std::wstring tapInf = findTapDriverInf();

    // Si aucun moteur valide n'est encore trouve dans les emplacements standards,
    // parcourir Uninstall pour retrouver un dossier personnalise ou un reste incomplet.
    if (validated.empty() || tapInf.empty()) {
        const size_t initialCount = candidatePaths.size();
        for (REGSAM view : {KEY_WOW64_64KEY, KEY_WOW64_32KEY}) {
            HKEY uninstall = nullptr;
            if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall", 0,
                              KEY_READ | view, &uninstall) != ERROR_SUCCESS)
                continue;
            wchar_t subkeyName[256]{};
            for (DWORD i = 0;; ++i) {
                DWORD nameLen = 256;
                const LSTATUS status =
                    RegEnumKeyExW(uninstall, i, subkeyName, &nameLen, nullptr, nullptr, nullptr, nullptr);
                if (status == ERROR_NO_MORE_ITEMS) break;
                if (status != ERROR_SUCCESS) continue;
                HKEY entry = nullptr;
                if (RegOpenKeyExW(uninstall, subkeyName, 0, KEY_READ | view, &entry) != ERROR_SUCCESS) continue;
                auto displayName = readRegistryString(entry, L"DisplayName");
                if (displayName.size() >= 7 && _wcsnicmp(displayName.c_str(), L"OpenVPN", 7) == 0) {
                    auto installLocation = readRegistryString(entry, L"InstallLocation");
                    registered.emplace_back(displayName, installLocation);
                    if (!installLocation.empty())
                        addCandidate(std::filesystem::path(installLocation) / L"bin/openvpn.exe");
                }
                RegCloseKey(entry);
            }
            RegCloseKey(uninstall);
        }
        for (size_t i = initialCount; i < candidatePaths.size(); ++i) evaluateCandidate(candidatePaths[i]);
    }

    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    using namespace winrt::Windows::Data::Json;
    JsonObject root;
    root.Insert(L"protocol", JsonValue::CreateNumberValue(1));
    root.Insert(L"architecture", JsonValue::CreateStringValue(wide(architecture)));
    root.Insert(L"driverInf", JsonValue::CreateStringValue(tapInf));

    auto toJsonArrayWide = [](const std::vector<std::wstring> &items) {
        JsonArray arr;
        for (const auto &item : items) arr.Append(JsonValue::CreateStringValue(item));
        return arr;
    };
    JsonArray probes;
    for (const auto &item : probeResults) probes.Append(JsonValue::CreateStringValue(wide(item)));
    JsonArray regArray;
    for (const auto &[displayName, installLocation] : registered) {
        JsonObject obj;
        obj.Insert(L"DisplayName", JsonValue::CreateStringValue(displayName));
        obj.Insert(L"InstallLocation", JsonValue::CreateStringValue(installLocation));
        regArray.Append(obj);
    }

    root.Insert(L"existing", toJsonArrayWide(existing));
    root.Insert(L"validated", toJsonArrayWide(validated));
    root.Insert(L"partial", toJsonArrayWide(partial));
    root.Insert(L"registered", regArray);
    root.Insert(L"probeResults", probes);
    std::cout << utf8(std::wstring(root.Stringify())) << "\n";
}
} // namespace neige
