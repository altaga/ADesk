// Actualización por Wi-Fi. Mientras llega el firmware, loop() queda dentro de ArduinoOTA.handle(); la pantalla
// sigue viva porque se dibuja en su propia tarea y la red pausa sus consultas (ver net.cpp).
// El servo no se mueve: antes del reinicio se suelta su señal y su pin queda trabado en bajo.
#include "ota.h"

#include <ArduinoOTA.h>
#include <WiFi.h>

#include "lock.h"
#include "secrets.h"
#include "status_leds.h"

#ifndef OTA_PASSWORD
#define OTA_PASSWORD ""
#endif

namespace {
bool started = false;
volatile int progress = -1;

bool passwordOk() {
  return strlen(OTA_PASSWORD) >= 16;
}
}  // namespace

bool otaEnabled() {
  return started;
}

int otaProgress() {
  return progress;
}

void otaHandle() {
  if (!started) {
    static bool warned = false;
    if (!passwordOk()) {
      if (!warned) Serial.println("[ota] disabled: OTA_PASSWORD (>= 16 chars) missing in secrets.h");
      warned = true;
      return;
    }
    if (WiFi.status() != WL_CONNECTED) return;
    ArduinoOTA.setHostname("caja-pasele");
    ArduinoOTA.setPort(3232);
    ArduinoOTA.setPassword(OTA_PASSWORD);
    ArduinoOTA.setRebootOnSuccess(true);
    ArduinoOTA.onStart([] {
      progress = 0;
      statusLedsTick(true, false);
      Serial.println("[ota] receiving firmware");
    });
    ArduinoOTA.onProgress([](unsigned int done, unsigned int total) {
      if (total) progress = (int)(done * 100ULL / total);
      statusLedsTick(true, false);
    });
    ArduinoOTA.onEnd([] {
      lockFreeze();  // el reinicio que sigue no debe mover el servo
      progress = 100;
      statusLedsTick(true, false);
      Serial.println("[ota] done, rebooting");
    });
    ArduinoOTA.onError([](ota_error_t e) {
      progress = -1;
      Serial.printf("[ota] failed (%d); keeping current firmware\n", (int)e);
    });
    ArduinoOTA.begin();
    started = true;
    Serial.printf("[ota] listening on %s:3232 (caja-pasele.local)\n", WiFi.localIP().toString().c_str());
    return;
  }
  ArduinoOTA.handle();
}
