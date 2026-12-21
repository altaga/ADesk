#include "health_api.h"

#include <ArduinoJson.h>
#include <WebServer.h>
#include <WiFi.h>
#include <esp_system.h>
#include <mbedtls/md.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "config.h"
#include "lock.h"
#include "net.h"

#if __has_include("secrets.h")
#include "secrets.h"
#endif

namespace {
constexpr size_t MAX_EVENTS = 10;
constexpr long MAX_CLOCK_SKEW_SEC = 120;

struct DiagEvent {
  uint32_t tsMs = 0;
  char code[32] = "";
  char severity[10] = "";
  char file[48] = "";
  int line = 0;
  char func[32] = "";
  char detail[96] = "";
};

WebServer server(80);
bool serverStarted = false;
uint32_t lastWorstLoopMs = 0;
DiagEvent ring[MAX_EVENTS];
size_t ringHead = 0;
size_t ringCount = 0;
portMUX_TYPE ringMux = portMUX_INITIALIZER_UNLOCKED;

const char* shortFilePath(const char* path) {
  if (!path) return "";
  const char* src = strstr(path, "src/");
  if (src) return src;
  const char* srcWin = strstr(path, "src\\");
  if (srcWin) return srcWin;
  const char* inc = strstr(path, "include/");
  if (inc) return inc;
  const char* incWin = strstr(path, "include\\");
  if (incWin) return incWin;
  const char* slash = strrchr(path, '/');
  const char* bslash = strrchr(path, '\\');
  const char* base = slash > bslash ? slash : bslash;
  return base ? base + 1 : path;
}

const char* resetReasonStr(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON: return "POWERON_RESET";
    case ESP_RST_SW: return "SW_RESET";
    case ESP_RST_PANIC: return "PANIC_CRASH";
    case ESP_RST_INT_WDT: return "INT_WATCHDOG";
    case ESP_RST_TASK_WDT: return "TASK_WATCHDOG";
    case ESP_RST_WDT: return "OTHER_WATCHDOG";
    case ESP_RST_BROWNOUT: return "BROWNOUT_RESET";
    case ESP_RST_DEEPSLEEP: return "DEEPSLEEP_RESET";
    default: return "UNKNOWN_RESET";
  }
}

bool constantTimeEqualsHex(const char* a, const char* b, size_t len) {
  uint8_t diff = 0;
  for (size_t i = 0; i < len; ++i) {
    diff |= (uint8_t)(a[i] ^ b[i]);
  }
  return diff == 0;
}

// Fail-closed HMAC-SHA256 verification using OTA_PASSWORD from secrets.h.
// Canonical string: "GET\n/api/health\n<unix_timestamp>"
bool verifyHealthAuth() {
#ifndef OTA_PASSWORD
  return false;
#else
  const char* secret = OTA_PASSWORD;
  if (!secret || strlen(secret) < 6) return false;

  if (!server.hasHeader("X-ADesk-Timestamp") || !server.hasHeader("X-ADesk-Signature")) {
    return false;
  }
  const String tsStr = server.header("X-ADesk-Timestamp");
  const String sigStr = server.header("X-ADesk-Signature");
  if (tsStr.length() < 9 || tsStr.length() > 16 || sigStr.length() != 64) {
    return false;
  }

  // Enforce anti-replay timestamp window whenever NTP clock is synced.
  const time_t now = time(nullptr);
  if (now > 1700000000) {
    const long reqTs = strtol(tsStr.c_str(), nullptr, 10);
    const long delta = (long)now - reqTs;
    if (delta > MAX_CLOCK_SKEW_SEC || delta < -MAX_CLOCK_SKEW_SEC) {
      return false;
    }
  }

  String canonical = "GET\n/api/health\n";
  canonical += tsStr;

  uint8_t digest[32];
  const mbedtls_md_info_t* mdInfo = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!mdInfo) return false;
  if (mbedtls_md_hmac(mdInfo,
                      reinterpret_cast<const unsigned char*>(secret), strlen(secret),
                      reinterpret_cast<const unsigned char*>(canonical.c_str()), canonical.length(),
                      digest) != 0) {
    return false;
  }

  static const char HEX_CHARS[] = "0123456789abcdef";
  char expected[65];
  for (size_t i = 0; i < 32; ++i) {
    expected[i * 2] = HEX_CHARS[(digest[i] >> 4) & 0x0F];
    expected[i * 2 + 1] = HEX_CHARS[digest[i] & 0x0F];
  }
  expected[64] = '\0';

  String sigLower = sigStr;
  sigLower.toLowerCase();
  return constantTimeEqualsHex(expected, sigLower.c_str(), 64);
#endif
}

void addFault(JsonArray& faults, const char* code, const char* severity, const char* file, int line, const char* func, const char* detail) {
  JsonObject f = faults.add<JsonObject>();
  f["code"] = code;
  f["severity"] = severity;
  f["file"] = file;
  f["line"] = line;
  f["function"] = func;
  f["detail"] = detail;
}

void handleHealth() {
  if (!verifyHealthAuth()) {
    server.send(401, "application/json", "{\"ok\":false,\"error\":\"UNAUTHORIZED\"}");
    return;
  }

  const NetStatus net = netStatus();
  const uint32_t freeHeap = ESP.getFreeHeap();
  const uint32_t minFreeHeap = ESP.getMinFreeHeap();
  const esp_reset_reason_t rst = esp_reset_reason();

  JsonDocument doc;
  doc["device"] = "m5stack-core2";
  doc["firmware_version"] = FW_VERSION;
  doc["uptime_ms"] = millis();
  doc["reset_reason"] = resetReasonStr(rst);

  JsonObject mem = doc["memory"].to<JsonObject>();
  mem["free_heap_bytes"] = freeHeap;
  mem["min_free_heap_bytes"] = minFreeHeap;

  JsonObject loopObj = doc["loop"].to<JsonObject>();
  loopObj["worst_ms"] = lastWorstLoopMs;

  JsonObject netObj = doc["network"].to<JsonObject>();
  netObj["configured"] = net.configured;
  netObj["wifi"] = net.wifi;
  netObj["ssid"] = net.ssid;
  netObj["ip"] = net.ip;
  netObj["rssi_dbm"] = net.rssi;
  netObj["time_ok"] = net.timeOk;
  netObj["mqtt"] = net.mqtt;
  netObj["last_http"] = net.lastHttp;
  netObj["last_poll_ms"] = net.lastPollMs;

  JsonObject lockObj = doc["lock"].to<JsonObject>();
  lockObj["open"] = lockIsOpen();
  lockObj["held"] = lockIsHeld();
  lockObj["manual"] = lockIsManual();

  JsonArray faults = doc["active_faults"].to<JsonArray>();
  bool hasError = false;
  bool hasWarn = false;

  if (freeHeap < 32768) {
    hasError = true;
    addFault(faults, "LOW_FREE_HEAP", "error", "src/main.cpp", 105, "loop",
             "Free heap below 32 KB; risk of allocation failure or crash.");
  }
  if (lastWorstLoopMs > 80) {
    hasWarn = true;
    addFault(faults, "LOOP_LATENCY_HIGH", "warn", "src/main.cpp", 93, "loopTiming",
             "Core 1 loop() exceeded 80 ms; buttons or servo tick may lag.");
  }
  if (net.wifi && net.rssi < -80) {
    hasWarn = true;
    addFault(faults, "WIFI_RSSI_LOW", "warn", "src/net.cpp", 1, "netTask",
             "Weak Wi-Fi signal (< -80 dBm); OTA and MQTT may drop.");
  }
  if (net.wifi && !net.timeOk && millis() > 20000) {
    hasWarn = true;
    addFault(faults, "NTP_TIME_UNSYNCED", "warn", "src/net.cpp", 1, "netTask",
             "System clock not synced via NTP after 20 s; TLS validation may fail.");
  }
  if (net.lastHttp != 0 && (net.lastHttp < 200 || net.lastHttp >= 300)) {
    hasError = true;
    char msg[72];
    snprintf(msg, sizeof(msg), "Backend poll returned HTTP %d instead of 2xx.", net.lastHttp);
    addFault(faults, "BACKEND_HTTP_ERROR", "error", "src/device_api.cpp", 1, "deviceApiPoll", msg);
  }
  if (rst == ESP_RST_PANIC || rst == ESP_RST_TASK_WDT || rst == ESP_RST_INT_WDT || rst == ESP_RST_BROWNOUT) {
    hasWarn = true;
    addFault(faults, "UNEXPECTED_RESET", "warn", "src/main.cpp", 21, "setup",
             resetReasonStr(rst));
  }

  JsonArray events = doc["recent_events"].to<JsonArray>();
  portENTER_CRITICAL(&ringMux);
  const size_t count = ringCount;
  const size_t start = (ringHead + MAX_EVENTS - count) % MAX_EVENTS;
  for (size_t i = 0; i < count; ++i) {
    const DiagEvent& ev = ring[(start + i) % MAX_EVENTS];
    JsonObject obj = events.add<JsonObject>();
    obj["ts_ms"] = ev.tsMs;
    obj["code"] = ev.code;
    obj["severity"] = ev.severity;
    obj["file"] = ev.file;
    obj["line"] = ev.line;
    obj["function"] = ev.func;
    obj["detail"] = ev.detail;
    if (strcmp(ev.severity, "error") == 0) hasError = true;
    else if (strcmp(ev.severity, "warn") == 0) hasWarn = true;
  }
  portEXIT_CRITICAL(&ringMux);

  const char* status = hasError ? "fault" : (hasWarn ? "degraded" : "healthy");
  doc["ok"] = !hasError;
  doc["status"] = status;

  String out;
  serializeJson(doc, out);
  server.send(hasError ? 503 : 200, "application/json", out);
}

void handleNotFound() {
  server.send(404, "application/json", "{\"ok\":false,\"error\":\"NOT_FOUND\"}");
}
}  // namespace

void healthApiBegin() {
  static const char* HEADER_KEYS[] = {"X-ADesk-Timestamp", "X-ADesk-Signature"};
  server.collectHeaders(HEADER_KEYS, 2);
  server.on("/api/health", HTTP_GET, handleHealth);
  server.onNotFound(handleNotFound);
}

void healthApiHandle() {
  if (!serverStarted) {
    if (WiFi.status() != WL_CONNECTED) return;
    server.begin();
    serverStarted = true;
    Serial.printf("[health] HTTP /api/health (HMAC) listo en http://%s/api/health\n",
                  WiFi.localIP().toString().c_str());
  }
  server.handleClient();
}

void healthApiReportLoopWorst(uint32_t worstMs) {
  lastWorstLoopMs = worstMs;
}

bool healthHasFault() {
  const NetStatus net = netStatus();
  if (ESP.getFreeHeap() < 32768) return true;
  if (lastWorstLoopMs > 80) return true;
  if (net.wifi && net.rssi < -80) return true;
  if (net.wifi && !net.timeOk && millis() > 20000) return true;
  if (net.lastHttp != 0 && (net.lastHttp < 200 || net.lastHttp >= 300)) return true;
  return false;
}

void healthApiRecordEvent(const char* code, const char* severity, const char* file, int line, const char* func, const char* detail) {
  portENTER_CRITICAL(&ringMux);
  DiagEvent& ev = ring[ringHead];
  ev.tsMs = millis();
  strncpy(ev.code, code ? code : "UNKNOWN", sizeof(ev.code) - 1);
  ev.code[sizeof(ev.code) - 1] = '\0';
  strncpy(ev.severity, severity ? severity : "warn", sizeof(ev.severity) - 1);
  ev.severity[sizeof(ev.severity) - 1] = '\0';
  strncpy(ev.file, shortFilePath(file), sizeof(ev.file) - 1);
  ev.file[sizeof(ev.file) - 1] = '\0';
  ev.line = line;
  strncpy(ev.func, func ? func : "", sizeof(ev.func) - 1);
  ev.func[sizeof(ev.func) - 1] = '\0';
  strncpy(ev.detail, detail ? detail : "", sizeof(ev.detail) - 1);
  ev.detail[sizeof(ev.detail) - 1] = '\0';
  ringHead = (ringHead + 1) % MAX_EVENTS;
  if (ringCount < MAX_EVENTS) ringCount++;
  portEXIT_CRITICAL(&ringMux);
}
