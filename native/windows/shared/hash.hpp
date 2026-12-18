#pragma once
#include "core.hpp"
namespace neige {
std::string sha256File(const std::filesystem::path &path);
std::string sha256Text(const std::string &text);
std::vector<std::string> sha256FilesParallel(const std::vector<std::filesystem::path> &paths);
}
