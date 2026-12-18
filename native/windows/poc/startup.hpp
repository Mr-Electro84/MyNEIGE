#pragma once
#include "platform.hpp"
#include "../shared/hash.hpp"
namespace neige {
void assertPlainTree(const std::filesystem::path &root);
void validateDistribution(const std::filesystem::path &root);
struct RuntimeFile {
    std::filesystem::path relative;
    std::string hash;
};
std::vector<RuntimeFile> runtimeManifest(const std::filesystem::path &source);
std::vector<RuntimeFile> dependenciesManifest(const std::filesystem::path &projectRoot,
                                              const std::vector<std::string> &dependencies);
void prepareRuntime(const std::filesystem::path &source, const std::filesystem::path &destination,
                    const std::filesystem::path &protectedRoot);
void prepareDependencies(const std::filesystem::path &projectRoot, const std::filesystem::path &destination,
                         const std::filesystem::path &protectedRoot);
void openDistributionLog(const std::string &name);
int runtimeCacheTest(const std::filesystem::path &projectRoot);
std::string nativeArchitectureName(uint16_t machine);
uint16_t detectNativeArchitectureMachine();
uint16_t peMachine(const std::filesystem::path &path);
bool isTapHardwareId(const std::wstring &id);
std::wstring findTapDriverInf();
void printOpenVpnPreflight();
} // namespace neige
