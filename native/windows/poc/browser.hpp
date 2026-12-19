#pragma once
#include "platform.hpp"
#include "session-lifetime.hpp"
namespace neige {
struct CredentialWaitResult {
    enum class Status { Received, UserStopped, SessionExpired };
    Status status = Status::UserStopped;
    std::string username;
    std::string password;
    ~CredentialWaitResult() {
        wipe(username);
        wipe(password);
    }
};
struct BrowserPilot {
    Job job;
    Child child;
    Handle channel;
    std::string pending;
    bool extendRequested = false;
    std::string installMode = "dev";
    std::filesystem::path executable, entry, userData, vault;
    void prepare(const Staging &staging, const std::filesystem::path &projectRoot);
    void launch(Firewall &firewall, bool selfTest = false);
    void proxyTest(Firewall &firewall);
    std::string profile();
    std::pair<std::string, std::string> credentials();
    CredentialWaitResult waitForCredentials(const SessionLifetime *lifetime = nullptr, bool sendAuthRequired = true);
    void ready(Firewall &firewall, uint16_t port, const std::string &token);
    void reconnected(Firewall &firewall, uint16_t port, const std::string &token);
    void connectFailed(const std::string &reason);
    void vpnSuspended(const std::string &reason);
    void fatalError(const std::string &code);
    void state(const std::string &value);
    bool wantsStop();
    void stop();
    void send(const std::string &frame);
    std::string poll();
    std::string wait(DWORD milliseconds);
};
int browserTest(const std::filesystem::path &projectRoot);
} // namespace neige
