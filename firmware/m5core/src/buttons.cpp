// Botones del frente leídos directo del chip táctil (FT6336U, I2C 0x38).
//
// M5Unified pasa el táctil por varias capas que pierden toques: se salta la lectura si el pin de interrupción no
// marca, guarda el estado por número de dedo y solo cuenta un botón si el dedo no se mueve y cae por debajo de la
// pantalla. Aquí se lee el chip en cada vuelta de loop() (~5 ms): basta con que un dedo esté en la zona.
// La zona empieza en la franja baja de la pantalla (y >= 200). No hay antirrebote: cada vez que una zona pasa de
// libre a tocada es un toque.
#include "buttons.h"

#include <M5Unified.h>

#ifdef PASELE_DIAG
#include <WiFi.h>
#endif

namespace {
constexpr uint8_t FT_ADDR = 0x38;
constexpr uint32_t FT_FREQ = 400000;
constexpr int ZONE_TOP = 200;  // y desde donde cuenta como botón

uint8_t held = 0;    // zonas tocadas en la vuelta anterior (bit 0 izq., 1 centro, 2 der.)
uint8_t tapped = 0;  // zonas que empezaron a tocarse en esta vuelta

struct Point {
  bool down;
  int x, y, event, weight;
};

// Lee hasta 2 dedos. Devuelve cuántos hay o -1 si falló el I2C.
int readChip(Point* pts) {
  uint8_t b[13];
  if (!M5.In_I2C.readRegister(FT_ADDR, 0x02, b, sizeof b, FT_FREQ)) return -1;
  int n = b[0] & 0x0F;
  if (n > 2) n = 0;  // valor inválido del chip
  for (int i = 0; i < n; i++) {
    const uint8_t* d = b + 1 + i * 6;
    pts[i].event = d[0] >> 6;  // 0 apoyó, 1 levantó, 2 contacto, 3 nada
    pts[i].x = ((d[0] & 0x0F) << 8) | d[1];
    pts[i].y = ((d[2] & 0x0F) << 8) | d[3];
    pts[i].weight = d[4];
    pts[i].down = pts[i].event == 0 || pts[i].event == 2;
  }
  return n;
}

#ifdef PASELE_DIAG
// Diagnóstico temporal: en el puerto 2323 manda una línea por cada cambio del táctil. Solo en compilaciones con
// -DPASELE_DIAG; la versión normal no abre ningún puerto.
WiFiServer diagServer(2323);
WiFiClient diag;
bool diagStarted = false;

void diagLog(const char* fmt, ...) {
  if (!diag || !diag.connected()) return;
  char line[160];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(line, sizeof line, fmt, ap);
  va_end(ap);
  diag.print(line);
}

void diagTick(int n, const Point* pts, uint8_t now) {
  if (!diagStarted && WiFi.status() == WL_CONNECTED) {
    diagServer.begin();
    diagStarted = true;
  }
  if (diagStarted && diagServer.hasClient()) {
    diag = diagServer.available();
    uint8_t th = 0, ctrl = 0, mon = 0, rate = 0;
    M5.In_I2C.readRegister(FT_ADDR, 0x80, &th, 1, FT_FREQ);
    M5.In_I2C.readRegister(FT_ADDR, 0x86, &ctrl, 1, FT_FREQ);
    M5.In_I2C.readRegister(FT_ADDR, 0x87, &mon, 1, FT_FREQ);
    M5.In_I2C.readRegister(FT_ADDR, 0x88, &rate, 1, FT_FREQ);
    diagLog("hola: umbral=%u ctrl=%u entra_monitor=%us periodo_activo=%u fw=%s\n", th, ctrl, mon, rate, "diag");
  }
  static int lastN = -2;
  static uint32_t lastLoop = 0, fails = 0;
  const uint32_t ms = millis();
  if (lastLoop && ms - lastLoop > 25) diagLog("%lu lazo lento %lu ms\n", ms, ms - lastLoop);
  lastLoop = ms;
  if (n < 0) {
    fails++;
    diagLog("%lu i2c fallo (%lu)\n", ms, fails);
    return;
  }
  // M5Unified, para comparar.
  const int m5n = M5.Touch.getCount();
  if (n != lastN || n > 0 || tapped) {
    if (n == 0 && lastN == 0 && !tapped) return;
    if (n == 0) diagLog("%lu libre  m5=%d\n", ms, m5n);
    for (int i = 0; i < n; i++)
      diagLog("%lu dedo%d x=%d y=%d ev=%d peso=%d zona=%d toque=%u m5=%d\n", ms, i, pts[i].x, pts[i].y, pts[i].event,
              pts[i].weight, pts[i].y >= ZONE_TOP ? (pts[i].x < 107 ? 0 : pts[i].x < 214 ? 1 : 2) : -1, tapped, m5n);
  }
  lastN = n;
}
#endif
}  // namespace

void buttonsUpdate() {
  Point pts[2];
  const int n = readChip(pts);
  uint8_t now = held;  // si el I2C falló, se conserva lo anterior (no inventa toques ni los suelta)
  if (n >= 0) {
    now = 0;
    for (int i = 0; i < n; i++) {
      if (!pts[i].down || pts[i].y < ZONE_TOP) continue;
      now |= 1 << (pts[i].x < 107 ? 0 : pts[i].x < 214 ? 1 : 2);
    }
  }
  tapped = now & ~held;
  held = now;
#ifdef PASELE_DIAG
  diagTick(n, pts, now);
#endif
}

bool buttonTapped(Front b) {
  return tapped & (1 << (uint8_t)b);
}
