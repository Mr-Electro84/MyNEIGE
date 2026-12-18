#pragma once
#include <cstdint>
#include <string>

namespace neige {

inline constexpr uint64_t tapTransientGraceMs = 3000;
inline constexpr uint64_t physicalPauseNoticeMs = 1500;
inline constexpr unsigned maxRelayAutoRestarts = 3;

// Convertit un diagnostic interne ou un message d'exception en code public sûr
// (aucun secret, chemin, adresse IP ou texte brut OpenVPN).
inline std::string classifyConnectionError(const std::string &lastDiagnostic, const std::string &errorMessage) {
    if (lastDiagnostic == "AUTHENTICATION_OR_SERVER_POLICY_REJECTED" ||
        errorMessage.find("authentication failed") != std::string::npos ||
        errorMessage.find("repeated authentication") != std::string::npos)
        return "AUTH_FAILED";
    if (lastDiagnostic == "SERVER_CERTIFICATE_REJECTED" || lastDiagnostic == "TLS_HANDSHAKE_FAILED" ||
        lastDiagnostic == "CIPHER_NEGOTIATION_REJECTED" ||
        errorMessage.find("data-cipher") != std::string::npos)
        return "TLS_ERROR";
    if (lastDiagnostic == "VPN_SERVER_DNS_FAILED" || lastDiagnostic == "VPN_SERVER_TCP_CONNECT_FAILED" ||
        errorMessage.find("No usual IPv4 network") != std::string::npos ||
        errorMessage.find("No preferred non-MyNEIGE default route") != std::string::npos ||
        errorMessage.find("Tunnel DNS resolution failed") != std::string::npos ||
        errorMessage.find("HTTPS request failed") != std::string::npos)
        return "NETWORK_UNREACHABLE";
    if (errorMessage.find("timed out") != std::string::npos)
        return "TIMEOUT";
    return "TUNNEL_FAILED";
}

inline std::string classifyFatalError(const std::string &errorMessage) {
    if (errorMessage.find("TAP") != std::string::npos || errorMessage.find("adapter") != std::string::npos)
        return "TAP_FAILED";
    if (errorMessage.find("WFP") != std::string::npos || errorMessage.find("firewall") != std::string::npos ||
        errorMessage.find("Fwpm") != std::string::npos)
        return "FIREWALL_FAILED";
    if (errorMessage.find("OpenVPN") != std::string::npos)
        return "OPENVPN_FAILED";
    return "INTERNAL_ERROR";
}

// Tolère uniquement les indisponibilités transitoires courtes de l'API adaptateur ;
// toute altération d'identité (LUID/GUID/nom/DNS) suspend immédiatement le tunnel.
struct TapHealthTracker {
    uint64_t graceMs = tapTransientGraceMs;
    bool failing = false;
    uint64_t firstFailureAt = 0;

    enum class Action { Healthy, Grace, Suspend };

    Action onHealthy() {
        failing = false;
        firstFailureAt = 0;
        return Action::Healthy;
    }

    Action onLookupFailed(uint64_t now) {
        if (!failing) {
            failing = true;
            firstFailureAt = now;
            return Action::Grace;
        }
        return (now >= firstFailureAt && now - firstFailureAt >= graceMs) ? Action::Suspend : Action::Grace;
    }

    Action onIdentityViolation() {
        failing = false;
        firstFailureAt = 0;
        return Action::Suspend;
    }
};

// Suit une micro-coupure de la route physique par défaut afin de retirer
// temporairement la route TAP de métrique 60000 puis de la restaurer au retour.
struct PhysicalOutageTracker {
    uint64_t noticeDelayMs = physicalPauseNoticeMs;
    bool active = false;
    bool pausedNotified = false;
    uint64_t startedAt = 0;

    struct MissingResult {
        bool justStarted = false;
        bool notifyPaused = false;
    };

    struct PresentResult {
        bool recovered = false;
        bool clearPausedNotice = false;
    };

    MissingResult onMissing(uint64_t now) {
        MissingResult result;
        if (!active) {
            active = true;
            pausedNotified = false;
            startedAt = now;
            result.justStarted = true;
        }
        if (!pausedNotified && now >= startedAt && now - startedAt >= noticeDelayMs) {
            pausedNotified = true;
            result.notifyPaused = true;
        }
        return result;
    }

    PresentResult onPresent() {
        PresentResult result;
        if (active) {
            result.recovered = true;
            result.clearPausedNotice = pausedNotified;
            active = false;
            pausedNotified = false;
            startedAt = 0;
        }
        return result;
    }
};

} // namespace neige
