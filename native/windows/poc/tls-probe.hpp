#pragma once
#include "common.hpp"
#include <wincrypt.h>

namespace neige {
// Parse strict d'une ligne de statut HTTP/1.0 ou HTTP/1.1 (code 100..599).
DWORD parseHttpStatusLine(const std::string &response);

// Validation de la chaîne de certificats serveur en mode cache uniquement :
// aucun téléchargement réseau (AIA, CRL, OCSP, CTL) n'est autorisé hors tunnel.
void verifyServerCertificateCacheOnly(PCCERT_CONTEXT certificate, const std::wstring &host);

// Vérifie que l'initialisation Schannel TLS 1.2/1.3 est disponible sur ce système.
void verifyTlsProbeSupport();

// Sonde HTTPS HEAD via le relais local authentifié (CONNECT + TLS Schannel 1.2/1.3).
DWORD httpsHead(uint16_t port, const std::string &token,
                const wchar_t *host = L"www.appigs.univ-avignon.fr",
                const wchar_t *path = L"/extranet/etu_suivi.html");
} // namespace neige
