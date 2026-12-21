#include "device_api.h"

#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <mbedtls/base64.h>
#include <mbedtls/md.h>
#include <time.h>

#include "config.h"
#include "roots.h"
#include "secrets.h"

namespace {

// Standard Webhooks: HMAC-SHA256 sobre "<id>.<timestamp>.<cuerpo>", con la clave
// decodificada de base64 (sin el prefijo whsec_). Devuelve "v1,<base64>" o "" si falla.
String sign(const String& id, const String& ts, const String& body) {
  const char* b64 = DEVICE_SECRET;
  if (strncmp(b64, "whsec_", 6) == 0) b64 += 6;

  uint8_t key[64];
  size_t keyLen = 0;
  if (mbedtls_base64_decode(key, sizeof key, &keyLen, (const uint8_t*)b64, strlen(b64)) != 0) return "";

  const String message = id + "." + ts + "." + body;
  uint8_t mac[32];
  if (mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), key, keyLen,
                      (const uint8_t*)message.c_str(), message.length(), mac) != 0) {
    return "";
  }

  uint8_t out[48];
  size_t outLen = 0;
  if (mbedtls_base64_encode(out, sizeof out, &outLen, mac, sizeof mac) != 0) return "";
  return "v1," + String((const char*)out, outLen);
}

String newMessageId() {
  char id[40];
  snprintf(id, sizeof id, "msg_%08x%08x%08x%08x", esp_random(), esp_random(), esp_random(), esp_random());
  return id;
}

}  // namespace

PollResult pollUnlock() {
  PollResult result;

  // Sin hora válida la firma sería rechazada y el certificado no se podría validar.
  const time_t now = time(nullptr);
  if (now < 1700000000) return result;

  const String body = String("{\"deviceId\":\"") + DEVICE_ID + "\"}";
  const String id = newMessageId();
  const String ts = String((unsigned long)now);
  const String signature = sign(id, ts, body);
  if (signature.isEmpty()) return result;

  WiFiClientSecure tls;
  tls.setCACert(WEB_ROOT_CAS);  // valida el certificado: nunca setInsecure()
  tls.setTimeout(HTTP_TIMEOUT_MS / 1000);

  HTTPClient http;
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);
  const String url = String(PASELE_BASE_URL) + "/api/devices/" + DEVICE_ID + "/unlock";
  if (!http.begin(tls, url)) return result;

  http.addHeader("Content-Type", "application/json");
  http.addHeader("webhook-id", id);
  http.addHeader("webhook-timestamp", ts);
  http.addHeader("webhook-signature", signature);

  result.httpCode = http.POST(body);
  if (result.httpCode == 200) {
    JsonDocument doc;
    if (!deserializeJson(doc, http.getString())) {
      JsonArrayConst open = doc["open"].as<JsonArrayConst>();
      result.openCount = open.isNull() ? 0 : (int)open.size();
    } else {
      result.httpCode = -2;  // respuesta que no es JSON válido: no abrir
    }
  }
  http.end();
  return result;
}

String describePoll(int httpCode) {
  switch (httpCode) {
    case 200: return "ok";
    case 401: return "signature rejected";
    case 404: return "device not registered";
    case 409: return "duplicate request";
    case 429: return "too many requests";
    case 503: return "service unavailable";
    case -2: return "invalid response";
    default: return httpCode < 0 ? "no response" : "error " + String(httpCode);
  }
}
