#define SECURITY_WIN32
#define SCHANNEL_USE_BLACKLISTS
#include "tls-probe.hpp"
#include <subauth.h>
#include <security.h>
#include <schannel.h>
#include <cstring>

namespace neige {
namespace {
struct CredGuard {
    CredHandle handle{};
    bool valid = false;
    ~CredGuard() {
        if (valid)
            FreeCredentialsHandle(&handle);
    }
};

struct ContextGuard {
    CtxtHandle handle{};
    bool valid = false;
    ~ContextGuard() {
        if (valid)
            DeleteSecurityContext(&handle);
    }
};

struct CertGuard {
    PCCERT_CONTEXT cert = nullptr;
    ~CertGuard() {
        if (cert)
            CertFreeCertificateContext(cert);
    }
};

struct ChainGuard {
    PCCERT_CHAIN_CONTEXT chain = nullptr;
    ~ChainGuard() {
        if (chain)
            CertFreeCertificateChain(chain);
    }
};

void acquireClientCredentials(CredGuard &cred) {
    // SCH_CREDENTIALS (Windows 10 1809+ et Windows 11) autorise TLS 1.2 sur Windows 10 22H2
    // et TLS 1.2/1.3 sur Windows 11 tout en interdisant SSL2/SSL3/TLS 1.0/TLS 1.1.
    TLS_PARAMETERS tlsParams{};
    tlsParams.grbitDisabledProtocols =
        SP_PROT_SSL2_CLIENT | SP_PROT_SSL3_CLIENT | SP_PROT_TLS1_0_CLIENT | SP_PROT_TLS1_1_CLIENT;
    SCH_CREDENTIALS modern{};
    modern.dwVersion = SCH_CREDENTIALS_VERSION;
    modern.dwFlags = SCH_CRED_MANUAL_CRED_VALIDATION | SCH_CRED_NO_DEFAULT_CREDS | SCH_USE_STRONG_CRYPTO;
    modern.cTlsParameters = 1;
    modern.pTlsParameters = &tlsParams;

    TimeStamp expiry{};
    SECURITY_STATUS status = AcquireCredentialsHandleW(nullptr, const_cast<LPWSTR>(UNISP_NAME_W), SECPKG_CRED_OUTBOUND,
                                                       nullptr, &modern, nullptr, nullptr, &cred.handle, &expiry);
    if (status == SEC_E_OK) {
        cred.valid = true;
        return;
    }

    // Repli déterministe vers TLS 1.2 uniquement si SCH_CREDENTIALS n'est pas accepté.
    SCHANNEL_CRED legacy{};
    legacy.dwVersion = SCHANNEL_CRED_VERSION;
    legacy.grbitEnabledProtocols = SP_PROT_TLS1_2_CLIENT;
    legacy.dwFlags = SCH_CRED_MANUAL_CRED_VALIDATION | SCH_CRED_NO_DEFAULT_CREDS | SCH_USE_STRONG_CRYPTO;
    status = AcquireCredentialsHandleW(nullptr, const_cast<LPWSTR>(UNISP_NAME_W), SECPKG_CRED_OUTBOUND, nullptr,
                                       &legacy, nullptr, nullptr, &cred.handle, &expiry);
    require(status == SEC_E_OK, "Cannot initialize TLS 1.2/1.3 Schannel credentials");
    cred.valid = true;
}

void recvEncrypted(SOCKET socket, Bytes &incoming, ULONGLONG deadline) {
    require(incoming.size() < 262144, "TLS record buffer limit exceeded");
    const auto now = GetTickCount64();
    require(now < deadline, "TLS probe timed out");
    const auto remaining = static_cast<long>(std::min<ULONGLONG>(deadline - now, 10000));
    require(readable(socket, remaining), "TLS probe timed out");
    char chunk[16384]{};
    const int got = recv(socket, chunk, sizeof(chunk), 0);
    require(got > 0, "TLS connection closed unexpectedly");
    incoming.insert(incoming.end(), reinterpret_cast<unsigned char *>(chunk),
                    reinterpret_cast<unsigned char *>(chunk) + got);
}

void runHandshake(SOCKET socket, CredGuard &cred, ContextGuard &ctx, const std::wstring &host, Bytes &incoming,
                  ULONGLONG deadline, bool initial) {
    const DWORD requestFlags = ISC_REQ_SEQUENCE_DETECT | ISC_REQ_REPLAY_DETECT | ISC_REQ_CONFIDENTIALITY |
                               ISC_REQ_EXTENDED_ERROR | ISC_REQ_ALLOCATE_MEMORY | ISC_REQ_STREAM |
                               ISC_REQ_USE_SUPPLIED_CREDS | ISC_REQ_MANUAL_CRED_VALIDATION;
    std::wstring targetName = host;
    SECURITY_STATUS status = SEC_I_CONTINUE_NEEDED;

    if (initial) {
        SecBuffer outBuf{0, SECBUFFER_TOKEN, nullptr};
        SecBufferDesc outDesc{SECBUFFER_VERSION, 1, &outBuf};
        DWORD outFlags = 0;
        TimeStamp expiry{};
        status = InitializeSecurityContextW(&cred.handle, nullptr, targetName.data(), requestFlags, 0, 0, nullptr, 0,
                                            &ctx.handle, &outDesc, &outFlags, &expiry);
        require(status == SEC_I_CONTINUE_NEEDED, "TLS ClientHello initialization failed");
        ctx.valid = true;
        if (outBuf.cbBuffer > 0 && outBuf.pvBuffer) {
            try {
                sendAll(socket, outBuf.pvBuffer, outBuf.cbBuffer);
            } catch (...) {
                FreeContextBuffer(outBuf.pvBuffer);
                throw;
            }
            FreeContextBuffer(outBuf.pvBuffer);
        }
    }

    unsigned steps = 0;
    while (status == SEC_I_CONTINUE_NEEDED || status == SEC_E_INCOMPLETE_MESSAGE) {
        require(++steps <= 64, "TLS handshake exceeded step limit");
        if (incoming.empty() || status == SEC_E_INCOMPLETE_MESSAGE)
            recvEncrypted(socket, incoming, deadline);

        SecBuffer inBufs[2]{
            {static_cast<unsigned long>(incoming.size()), SECBUFFER_TOKEN, incoming.data()},
            {0, SECBUFFER_EMPTY, nullptr},
        };
        SecBufferDesc inDesc{SECBUFFER_VERSION, 2, inBufs};
        SecBuffer outBuf{0, SECBUFFER_TOKEN, nullptr};
        SecBufferDesc outDesc{SECBUFFER_VERSION, 1, &outBuf};
        DWORD outFlags = 0;
        TimeStamp expiry{};

        status = InitializeSecurityContextW(&cred.handle, &ctx.handle, targetName.data(), requestFlags, 0, 0, &inDesc,
                                            0, nullptr, &outDesc, &outFlags, &expiry);

        if (outBuf.cbBuffer > 0 && outBuf.pvBuffer) {
            const bool shouldSend = status == SEC_E_OK || status == SEC_I_CONTINUE_NEEDED ||
                                    (FAILED(status) && (outFlags & ISC_RET_EXTENDED_ERROR));
            try {
                if (shouldSend)
                    sendAll(socket, outBuf.pvBuffer, outBuf.cbBuffer);
            } catch (...) {
                FreeContextBuffer(outBuf.pvBuffer);
                throw;
            }
            FreeContextBuffer(outBuf.pvBuffer);
        }

        if (status == SEC_E_INCOMPLETE_MESSAGE)
            continue;

        if (status == SEC_E_OK || status == SEC_I_CONTINUE_NEEDED) {
            if (inBufs[1].BufferType == SECBUFFER_EXTRA && inBufs[1].cbBuffer > 0) {
                const size_t extra = inBufs[1].cbBuffer;
                require(extra <= incoming.size(), "Invalid TLS extra buffer size");
                std::memmove(incoming.data(), incoming.data() + (incoming.size() - extra), extra);
                incoming.resize(extra);
            } else {
                incoming.clear();
            }
            if (status == SEC_E_OK)
                break;
            continue;
        }

        throw std::runtime_error("TLS handshake failed (Schannel " + std::to_string(static_cast<long>(status)) + ")");
    }
}

void shutdownTls(SOCKET socket, CredGuard &cred, ContextGuard &ctx) noexcept {
    try {
        DWORD shutdownType = SCHANNEL_SHUTDOWN;
        SecBuffer token{sizeof(shutdownType), SECBUFFER_TOKEN, &shutdownType};
        SecBufferDesc desc{SECBUFFER_VERSION, 1, &token};
        if (ApplyControlToken(&ctx.handle, &desc) != SEC_E_OK)
            return;
        SecBuffer outBuf{0, SECBUFFER_TOKEN, nullptr};
        SecBufferDesc outDesc{SECBUFFER_VERSION, 1, &outBuf};
        DWORD outFlags = 0;
        TimeStamp expiry{};
        const DWORD flags = ISC_REQ_SEQUENCE_DETECT | ISC_REQ_REPLAY_DETECT | ISC_REQ_CONFIDENTIALITY |
                            ISC_REQ_ALLOCATE_MEMORY | ISC_REQ_STREAM;
        InitializeSecurityContextW(&cred.handle, &ctx.handle, nullptr, flags, 0, 0, nullptr, 0, nullptr, &outDesc,
                                   &outFlags, &expiry);
        if (outBuf.cbBuffer > 0 && outBuf.pvBuffer) {
            try {
                sendAll(socket, outBuf.pvBuffer, outBuf.cbBuffer);
            } catch (...) {
            }
            FreeContextBuffer(outBuf.pvBuffer);
        }
    } catch (...) {
    }
}
} // namespace

DWORD parseHttpStatusLine(const std::string &response) {
    const auto lineEnd = response.find("\r\n");
    require(lineEnd != std::string::npos && lineEnd >= 12 && lineEnd <= 512, "Malformed HTTP status line");
    const std::string line = response.substr(0, lineEnd);
    for (unsigned char c : line)
        require(c >= 32 && c != 127, "HTTP status line contains a control character");
    const bool http11 = line.rfind("HTTP/1.1 ", 0) == 0;
    const bool http10 = line.rfind("HTTP/1.0 ", 0) == 0;
    require(http11 || http10, "Unsupported HTTP response version");
    require(line.size() == 12 || line[12] == ' ', "Malformed HTTP status code separator");
    for (size_t i = 9; i < 12; ++i)
        require(line[i] >= '0' && line[i] <= '9', "Invalid HTTP status code");
    const DWORD status = static_cast<DWORD>((line[9] - '0') * 100 + (line[10] - '0') * 10 + (line[11] - '0'));
    require(status >= 100 && status <= 599, "HTTP status code out of range");
    return status;
}

void verifyServerCertificateCacheOnly(PCCERT_CONTEXT certificate, const std::wstring &host) {
    require(certificate != nullptr && !host.empty(), "Missing server certificate or hostname");
    CERT_CHAIN_PARA chainPara{};
    chainPara.cbSize = sizeof(chainPara);
    LPSTR usages[] = {const_cast<LPSTR>(szOID_PKIX_KP_SERVER_AUTH)};
    chainPara.RequestedUsage.dwType = USAGE_MATCH_TYPE_AND;
    chainPara.RequestedUsage.Usage.cUsageIdentifier = 1;
    chainPara.RequestedUsage.Usage.rgpszUsageIdentifier = usages;

    ChainGuard chain;
    // CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL interdit tout téléchargement AIA/CTL/CRL hors tunnel
    // sur Windows 10 comme sur Windows 11, sans dépendre des options WinHTTP récentes.
    require(CertGetCertificateChain(HCCE_CURRENT_USER, certificate, nullptr, certificate->hCertStore, &chainPara,
                                    CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL, nullptr, &chain.chain) != 0 &&
                chain.chain != nullptr,
            "Cache-only certificate chain construction failed");

    SSL_EXTRA_CERT_CHAIN_POLICY_PARA sslPolicy{};
    sslPolicy.cbSize = sizeof(sslPolicy);
    sslPolicy.dwAuthType = AUTHTYPE_SERVER;
    sslPolicy.fdwChecks = 0;
    std::wstring serverName = host;
    sslPolicy.pwszServerName = serverName.data();

    CERT_CHAIN_POLICY_PARA policyPara{};
    policyPara.cbSize = sizeof(policyPara);
    policyPara.pvExtraPolicyPara = &sslPolicy;

    CERT_CHAIN_POLICY_STATUS policyStatus{};
    policyStatus.cbSize = sizeof(policyStatus);
    require(CertVerifyCertificateChainPolicy(CERT_CHAIN_POLICY_SSL, chain.chain, &policyPara, &policyStatus) != 0,
            "Certificate chain policy check failed");
    require(policyStatus.dwError == 0,
            ("Server certificate rejected (CryptoAPI " + std::to_string(policyStatus.dwError) + ")").c_str());
}

void verifyTlsProbeSupport() {
    CredGuard cred;
    acquireClientCredentials(cred);
}

DWORD httpsHead(uint16_t port, const std::string &token, const wchar_t *host, const wchar_t *path) {
    require(host != nullptr && path != nullptr, "Missing probe target");
    const std::wstring hostWide(host);
    const std::string hostUtf8 = utf8(hostWide);
    const std::string pathUtf8 = utf8(path);
    require(hostUtf8 == "www.appigs.univ-avignon.fr" || publicServiceHost(hostUtf8), "Probe host is not permitted");
    require(!pathUtf8.empty() && pathUtf8.front() == '/' && pathUtf8.size() <= 256 &&
                pathUtf8.find_first_of("\r\n\t ") == std::string::npos,
            "Invalid probe path");
    require(!token.empty() && token.find_first_of("\r\n") == std::string::npos, "Invalid proxy probe token");

    Socket socket( ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP));
    require(socket.s != INVALID_SOCKET, "Cannot create HTTPS probe socket");
    connectWithin(socket.s, endpoint(0x7f000001, port), 5000);
    socketTimeout(socket.s, 10000);

    std::string auth = "Basic " + basic64("myneige:" + token);
    std::string connectRequest = "CONNECT " + hostUtf8 + ":443 HTTP/1.1\r\nHost: " + hostUtf8 +
                                 ":443\r\nProxy-Authorization: " + auth + "\r\n\r\n";
    wipe(auth);
    try {
        sendText(socket.s, connectRequest);
    } catch (...) {
        wipe(connectRequest);
        throw;
    }
    wipe(connectRequest);

    const std::string proxyResponse = readHeader(socket.s);
    const DWORD proxyStatus = parseHttpStatusLine(proxyResponse);
    if (proxyStatus != 200)
        throw std::runtime_error("Proxy CONNECT failed (HTTP " + std::to_string(proxyStatus) +
                                 "); no direct fallback");

    CredGuard cred;
    acquireClientCredentials(cred);
    ContextGuard ctx;
    Bytes incoming;
    const ULONGLONG deadline = GetTickCount64() + 10000;
    runHandshake(socket.s, cred, ctx, hostWide, incoming, deadline, true);

    SecPkgContext_ConnectionInfo connInfo{};
    require(QueryContextAttributesW(&ctx.handle, SECPKG_ATTR_CONNECTION_INFO, &connInfo) == SEC_E_OK,
            "Cannot inspect negotiated TLS protocol");
    require((connInfo.dwProtocol & (SP_PROT_TLS1_2_CLIENT | SP_PROT_TLS1_3_CLIENT)) != 0,
            "TLS 1.2 or TLS 1.3 required");

    CertGuard serverCert;
    require(QueryContextAttributesW(&ctx.handle, SECPKG_ATTR_REMOTE_CERT_CONTEXT, &serverCert.cert) == SEC_E_OK &&
                serverCert.cert != nullptr,
            "Cannot inspect server TLS certificate");
    verifyServerCertificateCacheOnly(serverCert.cert, hostWide);

    SecPkgContext_StreamSizes sizes{};
    require(QueryContextAttributesW(&ctx.handle, SECPKG_ATTR_STREAM_SIZES, &sizes) == SEC_E_OK,
            "Cannot read TLS stream sizes");

    const std::string httpRequest = "HEAD " + pathUtf8 + " HTTP/1.1\r\nHost: " + hostUtf8 +
                                    "\r\nUser-Agent: MyNEIGE-PoC/1\r\nConnection: close\r\n\r\n";
    require(httpRequest.size() <= sizes.cbMaximumMessage, "HTTPS probe request exceeds TLS record size");

    Bytes record(sizes.cbHeader + httpRequest.size() + sizes.cbTrailer);
    std::memcpy(record.data() + sizes.cbHeader, httpRequest.data(), httpRequest.size());
    SecBuffer encryptBufs[4]{
        {sizes.cbHeader, SECBUFFER_STREAM_HEADER, record.data()},
        {static_cast<unsigned long>(httpRequest.size()), SECBUFFER_DATA, record.data() + sizes.cbHeader},
        {sizes.cbTrailer, SECBUFFER_STREAM_TRAILER, record.data() + sizes.cbHeader + httpRequest.size()},
        {0, SECBUFFER_EMPTY, nullptr},
    };
    SecBufferDesc encryptDesc{SECBUFFER_VERSION, 4, encryptBufs};
    require(EncryptMessage(&ctx.handle, 0, &encryptDesc, 0) == SEC_E_OK, "Cannot encrypt HTTPS probe request");
    const size_t encryptedSize = encryptBufs[0].cbBuffer + encryptBufs[1].cbBuffer + encryptBufs[2].cbBuffer;
    sendAll(socket.s, record.data(), encryptedSize);
    SecureZeroMemory(record.data(), record.size());

    std::string plaintext;
    unsigned decryptSteps = 0;
    while (plaintext.find("\r\n") == std::string::npos) {
        require(++decryptSteps <= 64, "HTTPS probe response exceeded record limit");
        if (incoming.empty())
            recvEncrypted(socket.s, incoming, deadline);

        SecBuffer decryptBufs[4]{
            {static_cast<unsigned long>(incoming.size()), SECBUFFER_DATA, incoming.data()},
            {0, SECBUFFER_EMPTY, nullptr},
            {0, SECBUFFER_EMPTY, nullptr},
            {0, SECBUFFER_EMPTY, nullptr},
        };
        SecBufferDesc decryptDesc{SECBUFFER_VERSION, 4, decryptBufs};
        const SECURITY_STATUS status = DecryptMessage(&ctx.handle, &decryptDesc, 0, nullptr);
        if (status == SEC_E_INCOMPLETE_MESSAGE) {
            recvEncrypted(socket.s, incoming, deadline);
            continue;
        }
        if (status == SEC_E_OK || status == SEC_I_RENEGOTIATE || status == SEC_I_CONTEXT_EXPIRED) {
            SecBuffer *extraBuf = nullptr;
            for (auto &buf : decryptBufs) {
                if (buf.BufferType == SECBUFFER_DATA && buf.cbBuffer > 0 && buf.pvBuffer) {
                    const size_t space = plaintext.size() < 16384 ? 16384 - plaintext.size() : 0;
                    const size_t take = std::min<size_t>(space, buf.cbBuffer);
                    plaintext.append(static_cast<const char *>(buf.pvBuffer), take);
                } else if (buf.BufferType == SECBUFFER_EXTRA && buf.cbBuffer > 0 && buf.pvBuffer) {
                    extraBuf = &buf;
                }
            }
            if (extraBuf) {
                const size_t extra = extraBuf->cbBuffer;
                require(extra <= incoming.size(), "Invalid TLS decrypted extra buffer");
                std::memmove(incoming.data(), extraBuf->pvBuffer, extra);
                incoming.resize(extra);
            } else {
                incoming.clear();
            }
            if (plaintext.find("\r\n") != std::string::npos)
                break;
            if (status == SEC_I_RENEGOTIATE) {
                runHandshake(socket.s, cred, ctx, hostWide, incoming, deadline, false);
                continue;
            }
            if (status == SEC_I_CONTEXT_EXPIRED)
                break;
            continue;
        }
        throw std::runtime_error("HTTPS response decryption failed (Schannel " +
                                 std::to_string(static_cast<long>(status)) + ")");
    }

    const DWORD httpStatus = parseHttpStatusLine(plaintext);
    shutdownTls(socket.s, cred, ctx);
    return httpStatus;
}
} // namespace neige
