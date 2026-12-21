// Pantalla de la caja (320x240, táctil). Identidad de ADesk:
// banda turquesa con el logo, hoja clara encima, texto en tinta y una sola luz amarilla.
//
// Se dibuja en un lienzo en PSRAM y se empuja de una vez: sin parpadeo.
#include "ui.h"

#include <M5Unified.h>
#include <math.h>

#include "config.h"
#include "device_api.h"
#include "secrets.h"
#include "ota.h"
#include "buttons.h"
#include <esp_system.h>

namespace {

using lgfx::color565;
using G = lgfx::LovyanGFX;

constexpr int W = 320, H = 240;

// ---- Paleta (la misma de la app) -------------------------------------------------------------
uint16_t cBrand() { return color565(20, 194, 195); }
uint16_t cInk() { return color565(6, 42, 46); }
uint16_t cPaper() { return color565(246, 250, 251); }
uint16_t cWhite() { return color565(255, 255, 255); }
uint16_t cLine() { return color565(214, 228, 230); }
uint16_t cQuiet() { return color565(86, 116, 122); }
uint16_t cSun() { return color565(255, 210, 63); }
uint16_t cGood() { return color565(22, 134, 88); }
uint16_t cWarn() { return color565(255, 186, 66); }
uint16_t cBad() { return color565(244, 124, 104); }

uint16_t mix(uint16_t a, uint16_t b, float t) {
  auto ch = [&](int shift, int bits) {
    const int mask = (1 << bits) - 1;
    const float x = ((a >> shift) & mask) * (1 - t) + ((b >> shift) & mask) * t;
    return (int)(x + 0.5f);
  };
  return (ch(11, 5) << 11) | (ch(5, 6) << 5) | ch(0, 5);
}

// ---- Estado del módulo -----------------------------------------------------------------------
M5Canvas canvas(&M5.Display);
bool canvasOk = false;

enum class Scene { Boot, Ready, Degraded, Opening, Details };
Scene scene = Scene::Boot;
uint32_t sceneSince = 0;
bool everReady = false;
uint32_t readySince = 0;
bool details = false;
uint32_t detailsSince = 0;
uint32_t lastTouch = 0, lastFrame = 0;

// ---- Diagnóstico ------------------------------------------------------------------------------
struct Power {
  int level = -1;  // % de batería; -1 sin lectura
  bool charging = false;
  float volts = 0;
} power;
uint32_t lastPowerRead = 0;
const char* resetText = "";

const char* describeReset(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON: return "power on";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_PANIC: return "firmware crash";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "watchdog (hang)";
    case ESP_RST_SW: return "software";
    case ESP_RST_EXT: return "reset button";
    case ESP_RST_DEEPSLEEP: return "wake from sleep";
    default: return "unknown";
  }
}

void readPower(uint32_t now) {
  if (lastPowerRead && now - lastPowerRead < 2000) return;
  lastPowerRead = now;
  power.level = M5.Power.getBatteryLevel();
  power.charging = M5.Power.isCharging() == m5::Power_Class::is_charging_t::is_charging;
  power.volts = M5.Power.getBatteryVoltage() / 1000.0f;
}

// ---- Piezas ----------------------------------------------------------------------------------

// ADesk app icon (same geometry as docs/brand/ADesk-Icon.svg, viewBox 360).
void logo(G* g, int x, int y, int size) {
  const float k = size / 360.0f;
  auto X = [&](float v) { return x + (int)((56 + v) * k + 0.5f); };
  auto Y = [&](float v) { return y + (int)((76 + v) * k + 0.5f); };
  auto L = [&](float v) { return (int)(v * k + 0.5f); };
  const uint16_t navy = color565(2, 13, 51);
  g->fillRoundRect(x, y, size, size, L(72), navy);
  // Letter D: straight left part plus round right side.
  g->fillCircle(X(144), Y(104), L(104), cWhite());
  g->fillRect(X(0), Y(0), X(144) - X(0), Y(208) - Y(0), cWhite());
  // Inner slot, open to the left, with rounded right corners.
  g->fillRoundRect(X(132), Y(66), X(178) - X(132), Y(142) - Y(66), L(23), navy);
  g->fillRect(X(0), Y(66), X(156) - X(0), Y(142) - Y(66), navy);
  g->fillRect(X(43), Y(85), X(156) - X(43), Y(123) - Y(85), cWhite());
}

void check(G* g, int cx, int cy, uint16_t c) {
  g->drawWideLine(cx - 5, cy, cx - 1, cy + 4, 1.6f, c);
  g->drawWideLine(cx - 1, cy + 4, cx + 6, cy - 4, 1.6f, c);
}

void wifiBars(G* g, int x, int y, int rssi, bool on, uint16_t c) {
  const int level = !on ? 0 : rssi > -55 ? 4 : rssi > -65 ? 3 : rssi > -75 ? 2 : 1;
  for (int i = 0; i < 4; i++) {
    const int h = 5 + i * 4;
    g->fillRoundRect(x + i * 6, y + 16 - h, 4, h, 1, i < level ? c : cLine());
  }
}

void cloud(G* g, int x, int y, uint16_t c) {
  g->fillCircle(x + 7, y + 11, 6, c);
  g->fillCircle(x + 14, y + 7, 7, c);
  g->fillCircle(x + 21, y + 11, 6, c);
  g->fillRect(x + 7, y + 11, 14, 6, c);
}

void server(G* g, int x, int y, uint16_t c, uint16_t dot) {
  g->fillRoundRect(x + 2, y + 1, 22, 8, 3, c);
  g->fillRoundRect(x + 2, y + 11, 22, 8, 3, c);
  g->fillCircle(x + 7, y + 5, 1, dot);
  g->fillCircle(x + 7, y + 15, 1, dot);
}

void spinner(G* g, int cx, int cy, int r, uint16_t c, uint32_t t) {
  const int a = (t / 3) % 360;
  g->fillArc(cx, cy, r - 2, r, a, a + 100, c);
}

void text(G* g, const char* s, int x, int y, const lgfx::IFont* f, uint16_t c, textdatum_t d = textdatum_t::middle_left) {
  g->setFont(f);
  g->setTextColor(c);
  g->setTextDatum(d);
  g->drawString(s, x, y);
}

const lgfx::IFont* F_BIG = &fonts::FreeSansBold24pt7b;
const lgfx::IFont* F_MID = &fonts::FreeSansBold18pt7b;
const lgfx::IFont* F_H = &fonts::efontJA_24_b;
const lgfx::IFont* F_B = &fonts::efontJA_16_b;
const lgfx::IFont* F_T = &fonts::efontJA_16;

void sheet(G* g, int top) { g->fillRoundRect(0, top, W, H - top + 28, 26, cPaper()); }

// Una fila de la lista de estado: icono, título, detalle a la derecha y punto de color.
void statusRow(G* g, int y, int kind, const char* title, const char* detail, int level, const NetStatus& n) {
  const uint16_t dot = level == 2 ? cGood() : level == 1 ? cWarn() : cBad();
  const uint16_t ic = level == 0 ? cQuiet() : cInk();
  if (kind == 0) wifiBars(g, 20, y + 7, n.rssi, n.wifi, ic);
  if (kind == 1) cloud(g, 18, y + 6, ic);
  if (kind == 2) server(g, 17, y + 6, ic, level == 2 ? cGood() : cBad());
  text(g, title, 52, y + 14, F_B, cInk());
  text(g, detail, 276, y + 14, F_T, cQuiet(), textdatum_t::middle_right);
  g->fillCircle(298, y + 14, 5, dot);
}

const char* quality(int rssi) { return rssi > -55 ? "great" : rssi > -65 ? "good" : rssi > -75 ? "fair" : "weak"; }

void clockText(char* out, size_t n, bool ok) {
  struct tm t;
  if (ok && getLocalTime(&t, 0)) strftime(out, n, "%H:%M", &t);
  else strlcpy(out, "--:--", n);
}

// ---- Escenas ---------------------------------------------------------------------------------

void drawBoot(G* g, const UiInput& in, uint32_t t) {
  const NetStatus& n = in.net;
  g->fillScreen(cBrand());
  logo(g, 20, 18, 40);
  text(g, "IoT", 70, 38, F_H, cInk());

  const bool done[4] = {n.wifi, n.timeOk, n.mqtt, n.lastHttp == 200};
  const char* names[4] = {"Wi-Fi", "Time", "Cloud", "IoT"};
  char detail[4][40];
  snprintf(detail[0], 40, "%s", !n.configured ? "not configured" : n.wifi ? n.ssid : "searching");
  snprintf(detail[1], 40, "%s", n.timeOk ? "synced" : "waiting");
  snprintf(detail[2], 40, "%s", n.mqtt ? "online" : "connecting");
  snprintf(detail[3], 40, "%s", n.lastHttp == 0 ? "not checked" : describePoll(n.lastHttp).c_str());

  int current = -1, finished = 0;
  for (int i = 0; i < 4; i++) {
    if (done[i]) finished++;
    else if (current < 0) current = i;
  }
  for (int i = 0; i < 4; i++) {
    const int y = 84 + i * 30;
    const int cx = 34, cy = y + 11;
    if (done[i]) {
      g->fillCircle(cx, cy, 11, cWhite());
      check(g, cx, cy, cGood());
    } else if (i == current) {
      g->fillCircle(cx, cy, 11, mix(cBrand(), cWhite(), 0.35f));
      spinner(g, cx, cy, 11, cInk(), t);
    } else {
      g->drawCircle(cx, cy, 11, mix(cBrand(), cInk(), 0.3f));
    }
    text(g, names[i], 56, cy, F_B, cInk());
    text(g, detail[i], 308, cy, F_T, mix(cBrand(), cInk(), 0.78f), textdatum_t::middle_right);
  }
  // Barra de avance.
  g->fillRoundRect(20, 214, 280, 8, 4, mix(cBrand(), cWhite(), 0.35f));
  const int fill = max(8, finished * 70);
  g->fillRoundRect(20, 214, fill, 8, 4, cWhite());
}

void drawReady(G* g, const UiInput& in, uint32_t t, bool degraded) {
  const NetStatus& n = in.net;
  const bool serverOk = n.lastHttp == 200;
  const uint16_t hero = !degraded ? cBrand() : (n.wifi && n.lastHttp != 0 && n.lastHttp != 200 && n.lastHttp != -1 && n.lastHttp != -2 ? cBad() : cWarn());
  g->fillScreen(hero);

  // Solo la hora arriba: el logo grande ya es la marca.
  char clock[8];
  clockText(clock, sizeof clock, n.timeOk);
  text(g, clock, 228, 22, F_B, cInk(), textdatum_t::middle_right);  // la esquina es de la batería

  // Logo grande con un halo que respira.
  const float breath = (sinf(t / 520.0f) + 1) * 0.5f;
  if (!degraded) {
    const uint16_t halo = mix(hero, cWhite(), 0.22f + 0.28f * breath);
    g->drawCircle(62, 62, 46 + (int)(breath * 4), halo);
    g->drawCircle(62, 62, 47 + (int)(breath * 4), halo);
  }
  logo(g, 22, 22, 80);

  // Mensaje principal.
  const char* title;
  const char* sub;
  if (!degraded) {
    title = "IoT";
    sub = "Waiting for payment";
  } else if (!n.wifi) {
    title = "No Wi-Fi";
    sub = "Searching signal…";
  } else if (n.lastHttp == 401) {
    title = "No access";
    sub = "Key rejected";
  } else if (n.lastHttp == 404) {
    title = "Not found";
    sub = "Device not registered";
  } else {
    title = "IoT offline";
    sub = "Back shortly…";
  }
  text(g, title, 118, 52, degraded ? F_MID : F_BIG, cInk());
  text(g, sub, 118, 86, F_T, mix(hero, cInk(), 0.85f));

  // Hoja con el estado.
  sheet(g, 112);
  const bool mqttOk = n.mqtt;
  char wifiDetail[48];
  // Long network names would overlap the row title; the signal bars already show quality.
  if (n.wifi && strlen(n.ssid) > 12) snprintf(wifiDetail, sizeof wifiDetail, "%s", n.ssid);
  else if (n.wifi) snprintf(wifiDetail, sizeof wifiDetail, "%s · %s", n.ssid, quality(n.rssi));
  else snprintf(wifiDetail, sizeof wifiDetail, "%s", n.configured ? "searching" : "not set up");
  statusRow(g, 124, 0, "Wi-Fi", wifiDetail, n.wifi ? (n.rssi > -75 ? 2 : 1) : 0, n);
  statusRow(g, 156, 1, "Live alerts", mqttOk ? "IoT" : "polls every 3 s", mqttOk ? 2 : 1, n);
  statusRow(g, 188, 2, "IoT", serverOk ? "connected" : n.lastHttp == 0 ? "not checked" : describePoll(n.lastHttp).c_str(), serverOk ? 2 : 0, n);

  char last[64];
  if (in.lastOpenAt > 0) {
    struct tm lt;
    char hhmm[8] = "--:--";
    time_t at = in.lastOpenAt;
    if (localtime_r(&at, &lt)) strftime(hhmm, sizeof hhmm, "%H:%M", &lt);
    snprintf(last, sizeof last, "Last opening %s · %u since boot", hhmm, (unsigned)in.openCount);
  } else {
    snprintf(last, sizeof last, "No openings · left/right: details");
  }
  text(g, last, 160, 229, &fonts::efontJA_12, cQuiet(), textdatum_t::middle_center);
}

void drawOpening(G* g, const UiInput& in, uint32_t t) {
  g->fillScreen(cPaper());
  // El amarillo se expande desde el centro.
  const float grow = min(1.0f, (millis() - sceneSince) / 260.0f);
  g->fillCircle(160, 112, (int)(grow * 230), cSun());
  if (grow < 0.35f) return;

  const float frac = 1.0f;
  const int cx = 160, cy = 104;
  g->fillArc(cx, cy, 66, 78, 0, 360, mix(cSun(), cInk(), 0.12f));
  if (frac > 0.01f) {
    const float a1 = 270 + 360 * frac;
    g->fillArc(cx, cy, 66, 78, 270, a1 >= 630 ? 629.9f : a1, cInk());
  }
  if (in.manualOpen) {
    text(g, "Manual", cx, cy - 2, F_MID, cInk(), textdatum_t::middle_center);
    text(g, "no payment", cx, cy + 32, F_T, mix(cSun(), cInk(), 0.8f), textdatum_t::middle_center);
  } else {
    text(g, "Paid", cx, cy - 2, F_MID, cInk(), textdatum_t::middle_center);
    text(g, "payment received", cx, cy + 32, F_T, mix(cSun(), cInk(), 0.8f), textdatum_t::middle_center);
  }
  text(g, in.manualOpen ? "Box open" : "Come on in!", 160, 206, F_H, cInk(), textdatum_t::middle_center);
  text(g, in.manualOpen ? "Tap center 5 times to close" : "Tap center button to close", 160, 228, F_T,
       mix(cSun(), cInk(), 0.8f), textdatum_t::middle_center);
  // Destellos.
  const int ray = (int)(6 + 4 * sinf(t / 140.0f));
  for (int i = 0; i < 8; i++) {
    const float a = i * 0.785398f + t / 2400.0f;
    g->drawWideLine(cx + cosf(a) * (88), cy + sinf(a) * 88, cx + cosf(a) * (88 + ray), cy + sinf(a) * (88 + ray), 1.5f, cInk());
  }
}

struct DetailRow {
  const char* k = "";
  char v[64] = "";
};

void setRow(DetailRow& r, const char* k, const char* fmt, ...) __attribute__((format(printf, 3, 4)));
void setRow(DetailRow& r, const char* k, const char* fmt, ...) {
  r.k = k;
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(r.v, sizeof r.v, fmt, ap);
  va_end(ap);
}

// Batería en la esquina superior derecha, en todas las pantallas: pila con su nivel y el porcentaje.
// Roja abajo de 20 % sin cargar; con un rayo mientras carga.
void drawBattery(G* g) {
  if (power.level < 0) return;
  const int level = power.level > 100 ? 100 : power.level;
  const bool low = level < 20 && !power.charging;
  const uint16_t ink = low ? cBad() : cInk();
  constexpr int bx = 284, by = 15, bw = 24, bh = 13;  // cuerpo de la pila
  g->fillRoundRect(bx - 2, by - 2, bw + 7, bh + 4, 4, cWhite());  // base clara: se lee sobre cualquier fondo
  g->drawRoundRect(bx, by, bw, bh, 3, ink);
  g->fillRect(bx + bw, by + 4, 2, bh - 8, ink);  // borne
  const int fill = (bw - 4) * level / 100;
  if (fill > 0) g->fillRect(bx + 2, by + 2, fill, bh - 4, ink);
  if (power.charging) {  // rayo sobre la pila
    const int cx = bx + bw / 2, cy = by + bh / 2;
    g->fillTriangle(cx + 1, cy - 6, cx - 4, cy + 1, cx, cy + 1, cSun());
    g->fillTriangle(cx - 1, cy + 6, cx + 4, cy - 1, cx, cy - 1, cSun());
  }
  char pct[8];
  snprintf(pct, sizeof pct, "%d%%", level);
  const int tw = g->textWidth(pct, F_B);
  g->fillRoundRect(bx - 8 - tw, by - 2, tw + 6, bh + 4, 4, cWhite());
  text(g, pct, bx - 5, by + bh / 2, F_B, ink, textdatum_t::middle_right);
}

// Actualización por Wi-Fi: barra de avance. No hay que tocar nada; al terminar se reinicia sola.
void drawUpdate(G* g, int pct) {
  g->fillScreen(cBrand());
  logo(g, 20, 18, 40);
  text(g, "IoT", 70, 38, F_H, cInk());
  text(g, "Updating", 160, 104, F_MID, cInk(), textdatum_t::middle_center);
  g->fillRoundRect(40, 140, 240, 16, 8, cWhite());
  if (pct > 0) g->fillRoundRect(40, 140, 240 * pct / 100, 16, 8, cInk());
  char line[32];
  snprintf(line, sizeof line, "%d%% · do not unplug", pct);
  text(g, line, 160, 182, F_T, cInk(), textdatum_t::middle_center);
}

void drawDetails(G* g, const UiInput& in) {
  const NetStatus& n = in.net;
  g->fillScreen(cPaper());
  g->fillRect(0, 0, W, 44, cBrand());
  logo(g, 12, 8, 28);
  text(g, "Device details", 50, 22, F_B, cInk());
  text(g, "left or right to close", 160, 232, &fonts::efontJA_12, cQuiet(), textdatum_t::middle_center);

  char v[64], clock[24] = "--";
  struct tm t;
  if (n.timeOk && getLocalTime(&t, 0)) strftime(clock, sizeof clock, "%b %d  %H:%M:%S", &t);
  const uint32_t up = millis() / 1000;
  const uint32_t age = n.lastPollMs ? (millis() - n.lastPollMs) / 1000 : 0;

  DetailRow rows[10];
  if (n.wifi) setRow(rows[0], "Network", "%s  (%d dBm)", n.ssid, n.rssi);
  else setRow(rows[0], "Network", "offline");
  setRow(rows[1], "IP", "%s", n.wifi ? n.ip : "—");
  setRow(rows[2], "Time", "%s", clock);
  setRow(rows[3], "Cloud", "%s", n.mqtt ? "online" : "offline");
  if (n.lastPollMs) setRow(rows[4], "IoT", "%s · %u s ago", describePoll(n.lastHttp).c_str(), (unsigned)age);
  else setRow(rows[4], "IoT", "not checked");
  setRow(rows[5], "Device", "%s", DEVICE_ID);
  setRow(rows[6], "Version", "v%s%s · %u min", FW_VERSION, otaEnabled() ? " · OTA" : "", (unsigned)(up / 60));
  setRow(rows[7], "Memory", "%u KB free", (unsigned)(ESP.getFreeHeap() / 1024));
  if (power.level >= 0) setRow(rows[8], "Battery", "%d%% · %.2f V%s", power.level, power.volts, power.charging ? " · charging" : "");
  else setRow(rows[8], "Battery", "no reading");
  setRow(rows[9], "Last restart", "%s", resetText);
  (void)v;
  for (int i = 0; i < 10; i++) {
    const int y = 56 + i * 18;
    text(g, rows[i].k, 16, y, F_T, cQuiet());
    text(g, rows[i].v, 304, y, F_B, cInk(), textdatum_t::middle_right);
    if (i < 9) g->drawFastHLine(16, y + 9, 288, cLine());
  }
}

}  // namespace

// La pantalla se dibuja en su propia tarea: dibujar un cuadro tarda decenas de ms (lienzo en PSRAM + SPI)
// y, si lo hiciera loop(), los toques cortos en los botones se perderían.
namespace {
SemaphoreHandle_t inputGuard;
UiInput shared;
volatile bool forceFrame = false;

void renderTask(void*) {
  for (;;) {
    const uint32_t now = millis();
    UiInput in;
    xSemaphoreTake(inputGuard, portMAX_DELAY);
    in = shared;
    xSemaphoreGive(inputGuard);
    const NetStatus& n = in.net;

    const int ota = otaProgress();
    if (ota >= 0) {
      G* g = canvasOk ? static_cast<G*>(&canvas) : static_cast<G*>(&M5.Display);
      drawUpdate(g, ota);
      drawBattery(g);
      if (canvasOk) canvas.pushSprite(0, 0);
      vTaskDelay(pdMS_TO_TICKS(150));
      continue;
    }

    const bool stale = everReady && n.lastPollMs && now - n.lastPollMs > 60000;
    const bool bootHold = everReady && now - readySince < 700;
    Scene next;
    if (in.paidOpen || in.manualOpen) next = Scene::Opening;
    else if (details) next = Scene::Details;
    else if (!everReady || bootHold) next = Scene::Boot;
    else if (!n.wifi || n.lastHttp != 200 || stale) next = Scene::Degraded;
    else next = Scene::Ready;
    if (next != scene) {
      scene = next;
      sceneSince = now;
      forceFrame = true;
    }

    // Ritmo de cuadros: fluido cuando hay animación, tranquilo cuando no.
    const uint32_t every = scene == Scene::Opening ? 33 : scene == Scene::Details ? 400 : scene == Scene::Boot ? 66 : 150;
    if (forceFrame || now - lastFrame >= every) {
      forceFrame = false;
      lastFrame = now;
      G* g = canvasOk ? static_cast<G*>(&canvas) : static_cast<G*>(&M5.Display);
      switch (scene) {
        case Scene::Boot: drawBoot(g, in, now); break;
        case Scene::Ready: drawReady(g, in, now, false); break;
        case Scene::Degraded: drawReady(g, in, now, true); break;
        case Scene::Opening: drawOpening(g, in, now); break;
        case Scene::Details: drawDetails(g, in); break;
      }
      drawBattery(g);
      if (canvasOk) canvas.pushSprite(0, 0);
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}
}  // namespace

void uiBegin() {
  resetText = describeReset(esp_reset_reason());
  Serial.printf("[box] last reset: %s\n", resetText);
  M5.Display.setBrightness(150);
  M5.Display.fillScreen(cBrand());
  canvas.setPsram(true);
  canvas.setColorDepth(16);
  canvasOk = canvas.createSprite(W, H) != nullptr;
  sceneSince = lastTouch = millis();
  inputGuard = xSemaphoreCreateMutex();
  // Núcleo 0, junto a la red: el núcleo 1 queda solo para loop() (botones, servo, llave), que nunca espera un cuadro.
  xTaskCreatePinnedToCore(renderTask, "pantalla", 8192, nullptr, 1, nullptr, 0);
}

void uiWake() {
  lastTouch = millis();
  forceFrame = true;
}

// Se llama desde loop() en cada vuelta: solo lee botones y batería y entrega el estado a la pantalla.
void uiFrame(const UiInput& in) {
  const uint32_t now = millis();
  const NetStatus& n = in.net;

  readPower(now);  // I2C: se queda en esta tarea, la misma que lee el táctil

  // Botones izquierdo y derecho: alternan los detalles, sin antirrebote. El central es la llave de mantenimiento.
  if (buttonTapped(Front::Left) || buttonTapped(Front::Right)) {
    lastTouch = now;
    details = !details;
    detailsSince = now;
    forceFrame = true;
  }
  if (details && now - detailsSince > 25000) details = false;

  const bool serverOk = n.wifi && n.timeOk && n.lastHttp == 200;
  if (!everReady && serverOk) {
    everReady = true;
    readySince = now;
    M5.Speaker.tone(1800, 80);
  }

  xSemaphoreTake(inputGuard, portMAX_DELAY);
  shared = in;
  xSemaphoreGive(inputGuard);
}
