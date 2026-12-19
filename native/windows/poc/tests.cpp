#include "session.hpp"
#include "startup.hpp"
#include "resilience.hpp"
#include "tls-probe.hpp"

namespace neige {
int selfTest() {
    unsigned passed = 0;
    auto test = [&](const char *name, const std::function<void()> &fn) {
        fn();
        ++passed;
        std::cout << "PASS " << name << "\n";
    };
    auto rejects = [](const std::function<void()> &fn) {
        bool rejected = false;
        try {
            fn();
        } catch (const std::exception &) {
            rejected = true;
        }
        require(rejected, "Expected rejection did not occur");
    };
    test("session de deux heures : avertissement unique cinq minutes avant la fin", [] {
        SessionLifetime session(1000, browserSessionSeconds);
        require(session.until == 7201000 && !session.warn(6900999), "Incorrect initial duration");
        require(session.warn(6901000) && session.remainingSeconds(6901000) == 300, "Warning missing");
        require(!session.warn(6902000) && !session.expired(7200999), "Duplicate or early expiration");
        require(session.expired(7201000) && session.remainingSeconds(7201000) == 0, "Expiration missing");
    });
    test("prolongation uniquement pendant l'avertissement et avant l'échéance", [] {
        SessionLifetime session(0, browserSessionSeconds);
        require(!session.extend(1000), "Unsolicited renewal accepted");
        require(session.warn(6900000) && session.extend(7199999), "Timely renewal refused");
        require(session.until == 14399999 && !session.warned, "Renewal did not reset two hours");
        require(!session.extend(7200000), "Duplicate renewal accepted");
        require(session.warn(14099999) && session.extend(14099999), "Second cycle cannot renew");
    });
    test("aucune prolongation ni avertissement après expiration ou réveil tardif", [] {
        SessionLifetime session(0, browserSessionSeconds);
        require(session.warn(6900000) && !session.extend(7200000), "Renewal at expiration accepted");
        require(!session.extend(9000000), "Expired session revived");
        SessionLifetime asleep(0, browserSessionSeconds);
        require(!asleep.warn(9000000) && asleep.expired(9000000), "Late wake revived the session");
    });
    test("SHA256 matches standard empty and abc vectors", [] {
        require(sha256Text("") == "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855",
                "Empty SHA256 mismatch");
        require(sha256Text("abc") == "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD",
                "SHA256 abc mismatch");
    });
    test("host snapshot tolerates automatic metric variation only", [] {
        Adapter adapter;
        adapter.address = 0xc0a80101;
        adapter.dns = {0xc0a801fe};
        MIB_IPINTERFACE_ROW row{};
        row.UseAutomaticMetric = TRUE;
        row.Metric = 35;
        auto before = interfaceSignature(adapter, row);
        row.Metric = 40;
        require(before == interfaceSignature(adapter, row), "Automatic Wi-Fi metric should not abort the pilot");
        row.UseAutomaticMetric = FALSE;
        require(before != interfaceSignature(adapter, row), "Metric policy changes must be detected");
        before = interfaceSignature(adapter, row);
        row.Metric = 41;
        require(before != interfaceSignature(adapter, row), "Fixed metric changes must be detected");
        row.Metric = 40;
        row.WeakHostReceive = TRUE;
        require(before != interfaceSignature(adapter, row), "Weak-host receive changes must be detected");
        row.WeakHostReceive = FALSE;
        adapter.dns.clear();
        require(before != interfaceSignature(adapter, row), "DNS changes must be detected");
    });
    test("management escaping", [] { require(managementQuote("a\\b\"c") == "\"a\\\\b\\\"c\"", "Escaping mismatch"); });
    test("management newline/NUL injection", [&] {
        rejects([] { managementQuote("pass\nsignal SIGTERM"); });
        rejects([] { managementQuote(std::string("a\0b", 3)); });
    });
    test("Windows argument escaping", [] {
        require(quoteArgument(L"C:\\space path\\") == L"\"C:\\space path\\\\\"",
                "Windows trailing slash quote mismatch");
    });
    test("hostname validation", [] {
        require(validHost("www.appigs.univ-avignon.fr") && !validHost("-bad.test") && !validHost("a..b") &&
                    !validHost("a/b") && !validHost("a.test."),
                "Hostname validation mismatch");
    });
    test("university scope rejects suffix lookalikes and local names", [] {
        require(universityHost("cas.univ-avignon.fr") && universityHost("univ-avignon.fr") &&
                    !universityHost("univ-avignon.fr.attacker.test") && !universityHost("eviluniv-avignon.fr") &&
                    !universityHost("127.0.0.1") && !universityHost("a..univ-avignon.fr"),
                "University scope mismatch");
    });
    test("mises à jour GitHub limitées aux noms exacts et au relais public", [] {
        for (const auto &host : {"raw.githubusercontent.com", "github.com",
                                 "release-assets.githubusercontent.com",
                                 "objects.githubusercontent.com"})
            require(browserHost(host) && publicServiceHost(host),
                    "GitHub update hosts must use the public relay");
        for (const auto &host : {"my-neige.42web.io", "api.github.com", "gist.github.com",
                                 "www.github.com", "github.com.evil.test", "github.com.",
                                 "githubusercontent.com", "evil.githubusercontent.com",
                                 "raw.githubusercontent.com.evil.test", "raw.githubusercontent.com."})
            require(!browserHost(host), "Update host scope escaped");
    });
    test("browser scope admits RENATER and embedded learning dependencies only", [] {
        for (const auto &host : {"partage.univ-avignon.fr", "cloud.univ-avignon.fr", "sp.partage.renater.fr",
                                 "webmail.partage.renater.fr", "www.youtube.com", "www.youtube-nocookie.com",
                                 "rr1---sn-test.googlevideo.com", "i.ytimg.com", "youtubei.googleapis.com",
                                 "youtube.googleapis.com", "jnn-pa.googleapis.com", "yt3.ggpht.com",
                                 "www.gstatic.com", "fonts.gstatic.com", "www.google.com", "fonts.googleapis.com",
                                 "avignon.h5p.com", "eu-west-1.cdn.h5p.com", "h5p.org", "content.h5p.io",
                                 "cdnjs.cloudflare.com"})
            require(browserHost(host), "Missing browser dependency");
        for (const auto &host : {"evil.test", "evilyoutube.com", "youtube.com.evil.test", "renater.fr.evil.test",
                                 "evilrenater.fr", "127.0.0.1", "a..youtube.com", "google.com",
                                 "drive.google.com", "storage.googleapis.com", "youtube.com.", "h5p.com.evil.test"})
            require(!browserHost(host), "Browser dependency allowlist escaped");
    });
    test("routage public explicite et absence de repli pour les services protégés", [&] {
        for (const auto &host : {"partage.univ-avignon.fr", "sp.partage.renater.fr", "webmail.partage.renater.fr",
            "www.youtube.com", "www.youtube-nocookie.com", "rr1.googlevideo.com", "i.ytimg.com", "avignon.h5p.com",
            "cdn.jsdelivr.net", "cdnjs.cloudflare.com"})
            require(publicServiceHost(host) && browserHost(host), "Missing public service route");
        for (const auto &host : {"www.appigs.univ-avignon.fr", "cas.univ-avignon.fr", "idp.univ-avignon.fr",
            "ent.univ-avignon.fr", "cloud.univ-avignon.fr", "e-uapv2026.univ-avignon.fr", "evil.test",
            "partage.univ-avignon.fr.evil.test", "evilrenater.fr", "cdn.jsdelivr.net.evil.test"})
            require(!publicServiceHost(host), "Protected or unknown service escaped to the public network");
        const auto header = publicConnectHeader("www.youtube.com", "Basic local-fixture");
        const auto request = parseConnect(header);
        require(request.host == "www.youtube.com" && request.authorization == "Basic local-fixture", "Public proxy lost CONNECT identity");
        rejects([] { publicConnectHeader("cas.univ-avignon.fr", "Basic local-fixture"); });
        rejects([] { publicConnectHeader("www.youtube.com", "Basic x\r\nInjected: value"); });
    });
    test("la saturation publique ne consomme pas le quota VPN", [] {
        RelaySlots slots;
        for (unsigned i = 0; i < RelaySlots::limit; ++i) require(slots.acquire(true), "Public slot missing");
        require(!slots.acquire(true), "Public quota exceeded");
        for (unsigned i = 0; i < RelaySlots::limit; ++i) require(slots.acquire(false), "Public traffic exhausted VPN quota");
        require(!slots.acquire(false), "VPN quota exceeded");
        slots.release(true); require(slots.acquire(true), "Released slot unavailable");
        for (unsigned i = 0; i < RelaySlots::limit; ++i) { slots.release(true); slots.release(false); }
        require(slots.publicActive == 0 && slots.protectedActive == 0, "Relay quota leaked");
    });
    test("la sortie publique refuse les adresses locales, privées et réservées", [] {
        for (const auto &address : {"127.0.0.1", "10.40.0.1", "192.168.1.1", "172.16.0.1", "169.254.1.1",
            "100.64.1.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.1"})
            require(!publicDestination(ipv4(address)), "Non-public destination escaped");
        require(publicDestination(ipv4("194.254.242.44")) && publicDestination(ipv4("142.251.154.4")),
                "Public target incorrectly refused");
    });
    test("les configurations des deux relais restent séparées et sans injection", [&] {
        Adapter network;
        network.name = "fixture"; network.guid = "fixture-guid";
        const std::string token(64, 'a');
        require(relayConfiguration(network, {0x01010101}, "partage.univ-avignon.fr", token, "public")
                    .rfind("MYNEIGE_PUBLIC_V1\n", 0) == 0, "Wrong public relay protocol");
        require(relayConfiguration(network, {0x01010101}, "www.appigs.univ-avignon.fr", token, "university", 12345)
                    .rfind("MYNEIGE_RELAY_V4\n", 0) == 0, "Wrong protected relay protocol");
        rejects([&] { relayConfiguration(network, {0x01010101}, "cas.univ-avignon.fr", token, "public"); });
        rejects([&] { relayConfiguration(network, {0x01010101}, "www.appigs.univ-avignon.fr", token, "university"); });
        rejects([&] { relayConfiguration(network, {}, "partage.univ-avignon.fr", token, "public"); });
        network.name = "injected\nvalue";
        rejects([&] { relayConfiguration(network, {0x01010101}, "partage.univ-avignon.fr", token, "public"); });
    });
    const std::string base =
        "client\ndev tun\nremote vpn.example.test 8443 tcp-client\nauth-user-pass\nremote-cert-tls "
        "server\nncp-ciphers AES-256-GCM:AES-256-CBC\nauth SHA512\n<ca>\n"
        "-----BEGIN CERTIFICATE-----\n"
        "MIIC2TCCAcGgAwIBAgIBATANBgkqhkiG9w0BAQsFADAkMSIwIAYDVQQDDBlNeU5F\n"
        "SUdFIHN5bnRoZXRpYyB0ZXN0IENBMB4XDTI2MTAyODE5NDI1OFoXDTM2MTAyNjE5\n"
        "NDI1OFowJDEiMCAGA1UEAwwZTXlORUlHRSBzeW50aGV0aWMgdGVzdCBDQTCCASIw\n"
        "DQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBANowRhyk9pETBtBc6qc7dkUNffX4\n"
        "aajNCfrdwmmnHgqWwhI99z7A9sbTwlfmVoE5GSmuF3Y4SIrGFLmZK5nlwyp+DSzM\n"
        "65xIsyAOn0sO+wY8Lw6DUXunvPJKgAD4szVjrQIVI1vConwxvZx9uwyDDoxA7+m6\n"
        "gcJS6/Btpd0pHlrYZZ5O6CTA2tn4s/+RhoIuoWawS0XBPEQEa3l1rQ4ITnIWXucy\n"
        "qYhQnLNPAXQeH/wiSoTgA/8xIeAxADvuzMGl2tWKwr9pkBWKiFOxlVcpekFB0nYL\n"
        "zO6QWadUBJ0eLaaGS031QKTBpLv6xT+YjbNl3bDcQnYaM47e6qek7LtepwECAwEA\n"
        "AaMWMBQwEgYDVR0TAQH/BAgwBgEB/wIBADANBgkqhkiG9w0BAQsFAAOCAQEAdw2M\n"
        "DuAzSGDXcZ2WtHGP0lOvevuGmRnab9sxpJVsoasHvwpyMCSpx1ABnO0Rjnn7OWB7\n"
        "DNRkUUPS1f+Fvz68qOCTYa/wt2RHXFP8IOsY0RAx83OjcC7pehCddohXtL0tyqs0\n"
        "JVBGjKlDMUqhMS+s/oeCRix37u50EjULWJUq5/b7yh765aK24CB8n9F6is/cueJz\n"
        "VUbhAmzppfrgtHH53noC9NmuWV6s950wzW6eyz3KTO+8hAQjINn36OobsDjuc8rq\n"
        "6jwKAPX8MVUeQBfrBEy4OEHuMLe29D5EKcBjZz8kon57iFsbKqr0dDJ2uBs0+lqw\n"
        "iUGv2xRb2N9048kEVw==\n"
        "-----END CERTIFICATE-----\n"
        "</ca>\n";
    test("profile regeneration", [&] {
        auto result = normalizeProfile(base);
        require(result.find("route-noexec\n") != std::string::npos &&
                    result.find("data-ciphers AES-256-GCM:AES-256-CBC") != std::string::npos &&
                    result.find("ncp-ciphers") == std::string::npos && result.find("persist-tun") == std::string::npos,
                "Unsafe profile output");
    });
    test("profile scripts/overrides rejected", [&] {
        rejects([&] { normalizeProfile(base + "up malicious.exe\n"); });
        rejects([&] { normalizeProfile(base + "remote attacker.test 443 tcp-client\n"); });
        rejects([&] { normalizeProfile(base + "config extra.ovpn\n"); });
        rejects([&] { normalizeProfile(base + "auth-user-pass passwords.txt\n"); });
    });
    test("profil indépendant du serveur, du port et de la CA", [&] {
        auto changed = base;
        const auto at = changed.find("vpn.example.test 8443");
        changed.replace(at, std::string("vpn.example.test 8443").size(), "other.example.test 1194");
        const auto normalized = normalizeProfile(changed);
        require(normalized.find("remote other.example.test 1194\n") != std::string::npos,
                "Server-specific validation remains");
        require(sha256Text(normalized) != sha256Text(normalizeProfile(base)), "Profile identity did not change");
    });
    test("directives dangereuses et transports non pris en charge refusés", [&] {
        for (const auto *directive : {"plugin evil.dll", "down evil.exe", "script-security 3", "redirect-gateway def1",
                "dhcp-option DNS 1.1.1.1", "management 127.0.0.1 1234", "ca other.pem", "cert client.pem",
                "key client.key", "proto udp", "route 0.0.0.0 0.0.0.0", "auth none"})
            rejects([&] { normalizeProfile(base + directive + "\n"); });
        for (const auto *remote : {"vpn.example.test 0 tcp-client", "vpn.example.test 65536 tcp-client",
                "vpn.example.test 443 udp", "vpn.example.test 443 tcp-client extra"}) {
            auto changed = base;
            const auto at = changed.find("vpn.example.test 8443 tcp-client");
            changed.replace(at, std::string("vpn.example.test 8443 tcp-client").size(), remote);
            rejects([&] { normalizeProfile(changed); });
        }
        rejects([&] { normalizeProfile(std::string(65536, 'x')); });
        rejects([&] { normalizeProfile(base + std::string(1, '\0')); });
    });
    test("le profil utilisateur ne peut affaiblir la vérification TLS", [&] {
        auto changed = base;
        const auto at = changed.find("remote-cert-tls server");
        changed.erase(at, std::string("remote-cert-tls server\n").size());
        rejects([&] { normalizeProfile(changed); });
        changed = base;
        changed.replace(changed.find("-----BEGIN CERTIFICATE-----"), 27, "-----BEGIN PRIVATE KEY-----");
        rejects([&] { normalizeProfile(changed); });
    });
    test("profile malformed inline data rejected", [&] {
        rejects([&] { normalizeProfile(base + "<ca>\n"); });
        auto broken = base;
        broken.erase(broken.find("</ca>"));
        rejects([&] { normalizeProfile(broken); });
    });
    test("DNS valid A answer", [] {
        auto packet = dnsQuery("target.test", 0x1234);
        packet[2] = 0x81;
        packet[3] = 0x80;
        packet[7] = 1;
        const Bytes answer{0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 10, 20, 30, 40};
        packet.insert(packet.end(), answer.begin(), answer.end());
        bool truncated = false;
        auto ips = dnsParse(packet, 0x1234, "target.test", truncated);
        require(!truncated && ips == std::vector<uint32_t>{0x0a141e28}, "DNS A parsing mismatch");
    });
    test("DNS ID/question/length rejected", [&] {
        auto packet = dnsQuery("target.test", 1);
        packet[2] = 0x81;
        packet[3] = 0x80;
        bool truncated = false;
        rejects([&] { dnsParse(packet, 2, "target.test", truncated); });
        rejects([&] { dnsParse(packet, 1, "other.test", truncated); });
        packet.resize(13);
        rejects([&] { dnsParse(packet, 1, "target.test", truncated); });
    });
    test("DNS truncation requests TCP", [] {
        auto packet = dnsQuery("target.test", 1);
        packet[2] = 0x83;
        packet[3] = 0x80;
        bool truncated = false;
        require(dnsParse(packet, 1, "target.test", truncated).empty() && truncated, "DNS TC flag ignored");
    });
    test("DNS compression loop rejected", [&] {
        auto packet = dnsQuery("target.test", 1);
        packet[2] = 0x81;
        packet[3] = 0x80;
        packet[12] = 0xc0;
        packet[13] = 0x0c;
        bool truncated = false;
        rejects([&] { dnsParse(packet, 1, "target.test", truncated); });
    });
    test("DNS unrelated answer rejected", [&] {
        auto packet = dnsQuery("target.test", 1);
        packet[2] = 0x81;
        packet[3] = 0x80;
        packet[7] = 1;
        Bytes rr{1, 'x', 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 10, 0, 0, 1};
        packet.insert(packet.end(), rr.begin(), rr.end());
        bool truncated = false;
        rejects([&] { dnsParse(packet, 1, "target.test", truncated); });
    });
    test("DNS compressed CNAME chain", [] {
        auto packet = dnsQuery("target.test", 1);
        packet[2] = 0x81;
        packet[3] = 0x80;
        packet[7] = 2;
        Bytes cname{0xc0, 0x0c, 0, 5, 0, 1, 0, 0, 0, 30, 0, 10, 3, 'c', 'd', 'n', 4, 't', 'e', 's', 't', 0};
        size_t aliasOffset = packet.size() + 12;
        packet.insert(packet.end(), cname.begin(), cname.end());
        Bytes answer{0xc0, static_cast<unsigned char>(aliasOffset), 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 10, 0, 0, 7};
        packet.insert(packet.end(), answer.begin(), answer.end());
        bool truncated = false;
        require(dnsParse(packet, 1, "target.test", truncated) == std::vector<uint32_t>{0x0a000007},
                "CNAME resolution mismatch");
    });
    test("DNS CNAME cycle rejected", [&] {
        auto packet = dnsQuery("target.test", 1);
        packet[2] = 0x81;
        packet[3] = 0x80;
        packet[7] = 1;
        Bytes answer{0xc0, 0x0c, 0, 5, 0, 1, 0, 0, 0, 30, 0, 2, 0xc0, 0x0c};
        packet.insert(packet.end(), answer.begin(), answer.end());
        bool truncated = false;
        rejects([&] { dnsParse(packet, 1, "target.test", truncated); });
    });
    test("proxy short/incomplete headers rejected", [&] {
        rejects([] { parseConnect("abc"); });
        rejects([] { parseConnect("CONNECT target.test:443 HTTP/1.1\r\n"); });
    });
    test("relay diagnostics contain only validated generated metadata", [] {
        require(safeRelayDiagnostic("DNS_ATTEMPT_FAILED host=www.youtube.com stage=UDP_PARSE wsa=0 rcode=5 reason=RCODE"),
                "DNS diagnostic rejected");
        require(safeRelayDiagnostic("RELAY_REQUEST_FAILED host=partage.univ-avignon.fr stage=CONNECT wsa=10060") &&
                    safeRelayDiagnostic("RELAY_CAPACITY limit=16"), "Relay diagnostic rejected");
        for (const auto &line : {"RELAY_REQUEST_FAILED host=www.youtube.com/path?secret stage=DNS wsa=0",
             "RELAY_REQUEST_FAILED host=www.youtube.com stage=DNS wsa=0 token=secret",
             "DNS_ATTEMPT_FAILED host=www.youtube.com stage=UDP_PARSE wsa=0 rcode=0 reason=secret",
             "DNS_ATTEMPT_FAILED host=www.youtube.com stage=UDP_PARSE wsa=0 rcode=50 reason=RCODE"})
            require(!safeRelayDiagnostic(line), "Unsafe relay diagnostic accepted");
        require(browserRequestDiagnostic("UI_REQUEST_ERROR www.youtube.com subFrame ERR_TUNNEL_CONNECTION_FAILED") ==
                    "BROWSER_REQUEST_ERROR host=www.youtube.com type=subFrame error=ERR_TUNNEL_CONNECTION_FAILED",
                "Browser diagnostic rejected");
        require(browserRequestDiagnostic("UI_REQUEST_BLOCKED accounts.google.com subFrame") ==
                    "BROWSER_REQUEST_BLOCKED host=accounts.google.com type=subFrame", "Browser block diagnostic rejected");
        require(browserRequestDiagnostic("UI_MAIL_SSO RESPONSE https sp.partage.renater.fr POST 302") ==
                    "BROWSER_MAIL_SSO event=RESPONSE protocol=https host=sp.partage.renater.fr method=POST status=302",
                "Mail SSO diagnostic rejected");
        for (const auto &line : {"UI_REQUEST_ERROR www.youtube.com/path?secret subFrame ERR_FAILED",
             "UI_REQUEST_ERROR www.youtube.com subFrame secret", "UI_REQUEST_BLOCKED www.youtube.com secret",
             "UI_REQUEST_BLOCKED www.youtube.com subFrame token=secret",
             "UI_MAIL_SSO RESPONSE https sp.partage.renater.fr/path?ticket=secret POST 302",
             "UI_MAIL_SSO RESPONSE https sp.partage.renater.fr POST 99",
             "UI_MAIL_SSO RESPONSE https sp.partage.renater.fr POST 999",
             "UI_MAIL_SSO RESPONSE https sp.partage.renater.fr POST 302 token=secret",
             "UI_MAIL_SSO secret https sp.partage.renater.fr POST 302"})
            require(browserRequestDiagnostic(line).empty(), "Unsafe browser diagnostic accepted");
    });
    test("proxy authentication encoding", [] {
        require(basic64("myneige:secret") == "bXluZWlnZTpzZWNyZXQ=" && constantEqual("abc", "abc") &&
                    !constantEqual("abc", "abd"),
                "Authentication encoding mismatch");
    });
    test("CONNECT header validation", [] {
        auto request = parseConnect(
            "CONNECT target.test:443 HTTP/1.1\r\nHost: target.test:443\r\nProxy-Authorization: Basic aaa\r\n\r\n");
        require(request.host == "target.test" && request.authorization == "Basic aaa", "CONNECT parse mismatch");
    });
    test("CONNECT smuggling rejected", [&] {
        rejects([] { parseConnect("CONNECT target.test:443 HTTP/1.1\r\nContent-Length: 1\r\n\r\n"); });
        rejects([] {
            parseConnect(
                "CONNECT target.test:443 HTTP/1.1\r\nProxy-Authorization: a\r\nProxy-Authorization: b\r\n\r\n");
        });
        rejects([] { parseConnect("CONNECT target.test:80 HTTP/1.1\r\n\r\n"); });
        rejects([] { parseConnect("GET https://target.test/ HTTP/1.1\r\n\r\n"); });
    });
    test("SSH CONNECT restricted destination and distinct capability", [&] {
        const std::string host = "pedago.univ-avignon.fr";
        const auto ssh = sshProxyAuthorization(std::string(64, 'a'));
        require(ssh == "Basic bXluZWlnZS1zc2g6NzljZTM4MTdlNzlhM2U5ZjcxMzJiNjI1NjNmYjdmYjk1ODBiNjg1MmFiZjI4ODMyMTQ5MjQ0MzMxOTEwOTBkZQ==",
                "SSH capability differs from the JavaScript protocol");
        auto request = parseConnect("CONNECT " + host + ":22 HTTP/1.1\r\nProxy-Authorization: " + ssh + "\r\n\r\n", true);
        require(request.port == 22 && authorizedConnect(request, "Basic web-only", ssh), "SSH request refused");
        require(!authorizedConnect(request, ssh, ""), "Public relay accepted SSH");
        request.authorization = "Basic web-only";
        require(!authorizedConnect(request, "Basic web-only", ssh), "Web capability authorized SSH");
        auto web = parseConnect("CONNECT " + host + ":443 HTTP/1.1\r\nProxy-Authorization: " + ssh + "\r\n\r\n");
        require(!authorizedConnect(web, "Basic web-only", ssh), "SSH capability authorized web traffic");
        rejects([&] { parseConnect("CONNECT " + host + ":22 HTTP/1.1\r\n\r\n"); });
        for (const auto &target : {"cas.univ-avignon.fr:22", "pedago.univ-avignon.fr.evil.test:22",
             "127.0.0.1:22", "pedago.univ-avignon.fr:2222", "pedago.univ-avignon.fr:022"})
            rejects([&] { parseConnect("CONNECT " + std::string(target) + " HTTP/1.1\r\n\r\n", true); });
    });
    test("push metadata restricted extraction", [] {
        PushOptions push;
        push.observe(">LOG:0,,PUSH: Received control message: 'PUSH_REPLY,route-gateway 10.0.0.1,dhcp-option DNS "
                     "10.0.0.2,auth-token never-log-this'");
        require(push.gateway == 0x0a000001 && push.dns == std::vector<uint32_t>{0x0a000002}, "Push metadata mismatch");
    });
    test("push invalid DNS ignored", [] {
        PushOptions push;
        push.observe(">LOG:0,,PUSH_REPLY,dhcp-option DNS not-an-ip,route-gateway invalid'");
        require(push.dns.empty() && !push.gateway, "Invalid metadata admitted");
    });
    test("startup cipher advice is not an authentication failure", [] {
        require(!isCipherFailure(">LOG:0,I,Note: --cipher is not set. OpenVPN versions before 2.5 defaulted to BF-CBC "
                                 "as fallback when cipher negotiation failed in this case."),
                "Startup note misclassified");
        require(isCipherFailure(">LOG:0,,AUTH: Received control message: AUTH_FAILED,Data channel cipher negotiation "
                                "failed (no shared cipher)"),
                "Real negotiation failure not classified");
    });
    test("required encrypted DNS is not silently downgraded", [] {
        PushOptions push;
        push.observe(">LOG:0,,PUSH_REPLY,dns server 0 address 10.0.0.2,dns server 0 transport DoH'");
        require(push.unsupportedDnsPolicy, "Secure DNS requirement ignored");
        PushOptions port;
        port.observe(">LOG:0,,PUSH_REPLY,dns server 0 address 10.0.0.2:853'");
        require(port.unsupportedDnsPolicy, "DNS port requirement ignored");
    });
    test("diagnostics never reproduce server tokens or arbitrary states", [] {
        auto diagnostic = safeDiagnostic(">LOG:0,,AUTH_FAILED,opaque-secret-from-server");
        require(diagnostic == "AUTHENTICATION_OR_SERVER_POLICY_REJECTED" &&
                    diagnostic.find("secret") == std::string::npos,
                "Sensitive diagnostic reproduced");
        require(safeDiagnostic(">STATE:0,opaque-secret-from-server,reason").empty(), "Untrusted state logged");
        require(safeDiagnostic(">STATE:0,TCP_CONNECT,,192.0.2.1") == "STATE_TCP_CONNECT", "Known state not reported");
    });
    test("management hold and acknowledgements remain observable without secrets", [] {
        require(safeDiagnostic(">HOLD:Waiting for hold release:0") == "MANAGEMENT_WAITING_FOR_RELEASE",
                "Hold state lost");
        require(safeDiagnostic("SUCCESS: 'Auth' password entered, but not yet verified") ==
                    "MANAGEMENT_PASSWORD_ACCEPTED_LOCALLY",
                "Password acknowledgement lost");
        require(safeDiagnostic("ERROR: rejected opaque-secret") == "MANAGEMENT_COMMAND_REJECTED",
                "Unsafe command error");
    });
    test("management frames terminate with CRLF and reject extra commands", [&] {
        require(managementFrame("state on") == "state on\r\n", "Management line framing mismatch");
        rejects([] { managementFrame("state on\nsignal SIGTERM"); });
    });
    test("preflight architecture and TAP hardware ID rules", [&] {
        require(nativeArchitectureName(0x8664) == "X64" && nativeArchitectureName(0xAA64) == "Arm64",
                "Architecture mapping mismatch");
        rejects([] { (void)nativeArchitectureName(0x014c); });
        rejects([] { (void)nativeArchitectureName(0); });
        require(isTapHardwareId(L"tap0901") && isTapHardwareId(L"root\\tap0901") && isTapHardwareId(L"ROOT\\TAP0901"),
                "TAP hardware ID rejected");
        for (const auto *other : {L"ovpn-dco", L"root\\tap0901-foreign", L"tap0901.evil", L"root\\other", L""})
            require(!isTapHardwareId(other), "Foreign hardware ID accepted as TAP");
    });
    test("résilience : classification sûre des erreurs de connexion et fatales", [] {
        require(classifyConnectionError("AUTHENTICATION_OR_SERVER_POLICY_REJECTED", "opaque") == "AUTH_FAILED",
                "Auth failure misclassified");
        require(classifyConnectionError("VPN_SERVER_DNS_FAILED", "opaque") == "NETWORK_UNREACHABLE",
                "DNS failure misclassified");
        require(classifyConnectionError("TLS_HANDSHAKE_FAILED", "opaque") == "TLS_ERROR",
                "TLS failure misclassified");
        require(classifyConnectionError("INITIALIZATION", "VPN connection timed out") == "TIMEOUT",
                "Timeout misclassified");
        require(classifyConnectionError("INITIALIZATION", "other") == "TUNNEL_FAILED",
                "Generic failure misclassified");
        require(classifyFatalError("Cannot create dedicated TAP adapter") == "TAP_FAILED",
                "TAP fatal error misclassified");
        require(classifyFatalError("Begin WFP transaction (Windows 5)") == "FIREWALL_FAILED",
                "WFP fatal error misclassified");
        require(classifyFatalError("OpenVPN did not establish its management channel") == "OPENVPN_FAILED",
                "OpenVPN fatal error misclassified");
        require(classifyFatalError("unexpected internal issue") == "INTERNAL_ERROR",
                "Generic fatal error misclassified");
    });
    test("résilience : fenêtre de grâce TAP et suspension immédiate sur altération d'identité", [] {
        TapHealthTracker tap;
        require(tap.onLookupFailed(1000) == TapHealthTracker::Action::Grace, "First transient lookup should wait");
        require(tap.onLookupFailed(3999) == TapHealthTracker::Action::Grace, "Within grace window should wait");
        require(tap.onHealthy() == TapHealthTracker::Action::Healthy, "Recovery did not reset grace");
        require(tap.onLookupFailed(5000) == TapHealthTracker::Action::Grace, "New failure window did not restart");
        require(tap.onLookupFailed(8000) == TapHealthTracker::Action::Suspend, "Grace expiry did not suspend");
        require(tap.onIdentityViolation() == TapHealthTracker::Action::Suspend,
                "Identity violation must suspend immediately");
    });
    test("résilience : suivi des micro-coupures physiques et notifications de pause", [] {
        PhysicalOutageTracker outage;
        auto first = outage.onMissing(1000);
        require(first.justStarted && !first.notifyPaused, "Short micro-outage should not notify UI immediately");
        auto shortRecovered = outage.onPresent();
        require(shortRecovered.recovered && !shortRecovered.clearPausedNotice,
                "Short micro-outage recovery should stay silent");
        outage.onMissing(2000);
        auto beforeThreshold = outage.onMissing(3499);
        require(!beforeThreshold.justStarted && !beforeThreshold.notifyPaused, "Early pause notification");
        auto atThreshold = outage.onMissing(3500);
        require(atThreshold.notifyPaused, "Long outage did not notify UI");
        auto repeated = outage.onMissing(4000);
        require(!repeated.notifyPaused, "Duplicate pause notification");
        auto recovered = outage.onPresent();
        require(recovered.recovered && recovered.clearPausedNotice, "Recovery did not clear pause notice");
    });
    test("résilience : diagnostics sûrs du relais pour accept transitoire et rotation publique", [] {
        require(safeRelayDiagnostic("RELAY_PUBLIC_PORT_UPDATED"), "Public port update diagnostic refused");
        require(safeRelayDiagnostic("RELAY_ACCEPT_TRANSIENT wsa=10054"), "Transient accept diagnostic refused");
        require(!safeRelayDiagnostic("RELAY_ACCEPT_TRANSIENT wsa=9999999"), "Oversized WSA accepted");
        require(!safeRelayDiagnostic("RELAY_ACCEPT_TRANSIENT secret=abc"), "Unexpected accept field accepted");
    });
    test("sonde HTTPS Schannel : analyse stricte du statut HTTP et rejet hors ligne d'un certificat non approuvé", [&] {
        require(parseHttpStatusLine("HTTP/1.1 200 OK\r\n\r\n") == 200 &&
                    parseHttpStatusLine("HTTP/1.0 302 Found\r\n") == 302 &&
                    parseHttpStatusLine("HTTP/1.1 404\r\n") == 404 &&
                    parseHttpStatusLine("HTTP/1.1 502 Bad Gateway\r\n") == 502,
                "Valid HTTP status line rejected");
        for (const auto *bad : {"", "HTTP/2 200\r\n", "HTTP/1.1 99 Low\r\n", "HTTP/1.1 600 High\r\n",
                                "HTTP/1.1 2000 Bad\r\n", "HTTP/1.1 200 OK\n", "HTTP/1.1 200 \x01" "Bad\r\n"})
            rejects([&] { (void)parseHttpStatusLine(bad); });
        rejects([] { verifyServerCertificateCacheOnly(nullptr, L"www.appigs.univ-avignon.fr"); });
        // Décoder le certificat synthétique de test et vérifier qu'il est rejeté en mode cache-only.
        const auto certBegin = base.find("-----BEGIN CERTIFICATE-----");
        const auto certEnd = base.find("-----END CERTIFICATE-----");
        require(certBegin != std::string::npos && certEnd != std::string::npos, "Synthetic cert missing");
        const std::string pem = base.substr(certBegin, certEnd - certBegin + 25);
        DWORD derLength = 0;
        require(CryptStringToBinaryA(pem.c_str(), static_cast<DWORD>(pem.size()), CRYPT_STRING_BASE64HEADER, nullptr,
                                     &derLength, nullptr, nullptr) != 0 && derLength > 0,
                "Cannot size synthetic DER cert");
        Bytes der(derLength);
        require(CryptStringToBinaryA(pem.c_str(), static_cast<DWORD>(pem.size()), CRYPT_STRING_BASE64HEADER, der.data(),
                                     &derLength, nullptr, nullptr) != 0,
                "Cannot decode synthetic DER cert");
        PCCERT_CONTEXT cert = CertCreateCertificateContext(X509_ASN_ENCODING, der.data(), derLength);
        require(cert != nullptr, "Cannot construct synthetic cert context");
        struct FreeCert {
            PCCERT_CONTEXT p;
            ~FreeCert() { CertFreeCertificateContext(p); }
        } freeCert{cert};
        rejects([&] { verifyServerCertificateCacheOnly(cert, L"www.appigs.univ-avignon.fr"); });
        rejects([&] { verifyServerCertificateCacheOnly(cert, L""); });
    });
    test("sonde HTTPS Schannel : filtrage d'hôte, authentification CONNECT et échec fermé sur rejet proxy", [&] {
        rejects([] { (void)httpsHead(1, "token", L"evil.test", L"/"); });
        rejects([] { (void)httpsHead(1, "token", L"cas.univ-avignon.fr", L"/"); });
        rejects([] { (void)httpsHead(1, "token", L"www.appigs.univ-avignon.fr", L"relative"); });
        rejects([] { (void)httpsHead(1, "token", L"www.appigs.univ-avignon.fr", L"/bad path"); });
        rejects([] { (void)httpsHead(1, "token", L"www.appigs.univ-avignon.fr", L"/a\r\nb"); });
        uint16_t port = 0;
        auto listener = loopbackListener(port);
        std::string observedHeader;
        std::thread server([&] {
            if (!readable(listener.s, 5000))
                return;
            Socket client(accept(listener.s, nullptr, nullptr));
            if (client.s == INVALID_SOCKET)
                return;
            socketTimeout(client.s, 3000);
            try {
                observedHeader = readHeader(client.s);
                sendText(client.s, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            } catch (...) {
            }
        });
        rejects([&] { (void)httpsHead(port, "fixture-token", L"www.appigs.univ-avignon.fr", L"/extranet/etu_suivi.html"); });
        server.join();
        const auto parsed = parseConnect(observedHeader);
        require(parsed.host == "www.appigs.univ-avignon.fr" && parsed.port == 443 &&
                    parsed.authorization == "Basic " + basic64("myneige:fixture-token"),
                "Unexpected CONNECT request from Schannel HTTPS probe");
    });
    std::cout << passed << " protocol tests passed. No VPN, WFP or routing changes performed.\n";
    return 0;
}
} // namespace neige
