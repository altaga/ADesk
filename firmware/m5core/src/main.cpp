// Caja Pasele — M5Stack Core2.
//
// Núcleo 1 (este archivo): servo, pantalla y táctil, siempre fluidos.
// Núcleo 0 (net.cpp): Wi-Fi, hora, AWS IoT y consultas a Pasele; puede bloquearse sin afectar al servo.
#include <M5Unified.h>
#include <time.h>

#include "config.h"
#include "buttons.h"
#include "health_api.h"
#include "lock.h"
#include "net.h"
#include "ota.h"
#include "status_leds.h"
#include "ui.h"

namespace {
uint32_t vibrationOff = 0;
uint32_t openCount = 0;
time_t lastOpenAt = 0;
}  // namespace

void setup() {
  lockQuietPin();  // antes que nada: el servo no recibe ningún pulso mientras arranca la placa
  auto cfg = M5.config();
  // El servo está en el Port A (GPIO 33). M5Unified, al arrancar, busca pantallas y bocinas externas por ese
  // puerto y le manda pulsos de reloj I2C al servo: se desactiva todo lo externo.
  cfg.external_display_value = 0;
  cfg.external_speaker_value = 0;
  cfg.external_imu = false;
  cfg.external_rtc = false;
  // output_power queda encendido: el servo recibe corriente una sola vez, aquí, con su señal trabada en bajo.
  M5.begin(cfg);
  lockQuietPin();
  Serial.printf("[box] PMIC %s\n", M5.Power.getType() == m5::Power_Class::pmic_axp2101 ? "AXP2101 (Core2 v1.1)"
                                     : M5.Power.getType() == m5::Power_Class::pmic_axp192 ? "AXP192 (Core2 v1.0)" : "other");
  Serial.begin(115200);
  Serial.printf("\nIoT box v%s\n", FW_VERSION);
  M5.Speaker.setVolume(90);

  uiBegin();
  lockBegin();
  netBegin();
  healthApiBegin();
  statusLedsBegin();
}

// Prueba de banco por el cable USB: "servo 12" abre (queda abierta hasta un toque al botón central). Otros ángulos se ignoran.
// Solo funciona con acceso físico al puerto serie; no existe por red.
void serialTest() {
  static String line;
  while (Serial.available()) {
    const char ch = (char)Serial.read();
    if (ch != '\n' && ch != '\r') {
      if (line.length() < 24) line += ch;
      continue;
    }
    int deg;
    if (sscanf(line.c_str(), "servo %d", &deg) == 1 && deg == SERVO_OPEN_DEG) {
      Serial.printf("[test] servo to %d degrees\n", deg);
      lockOpen();
    }
    line = "";
  }
}

// Llave de mantenimiento: 5 toques seguidos al botón central (cada uno a menos de 1.5 s del anterior).
void maintenanceKey() {
  // Abierta por un pago: un solo toque al botón central la cierra.
  if (lockIsHeld() && buttonTapped(Front::Center)) {
    lockClose();
    M5.Speaker.tone(1400, 160);
    uiWake();
    Serial.println("[box] closed with center button");
    return;
  }
  static uint8_t taps = 0;
  static uint32_t lastTap = 0;
  const uint32_t now = millis();
  if (taps && now - lastTap > 1500) taps = 0;
  if (!buttonTapped(Front::Center)) return;
  taps++;
  lastTap = now;
  if (taps < 5) {
    M5.Speaker.tone(1800, 30);  // confirma que el toque se registró
    return;
  }
  taps = 0;
  lockToggleManual();
  M5.Speaker.tone(lockIsManual() ? 2600 : 1400, 160);
  uiWake();
  Serial.printf("[box] maintenance key: %s\n", lockIsManual() ? "open" : "closing");
}

// Diagnóstico: peor tiempo entre dos vueltas de loop() (si sube, los botones pueden perder toques).
void loopTiming() {
  static uint32_t last = 0, worst = 0, report = 0;
  const uint32_t now = millis();
  if (last && now - last > worst) worst = now - last;
  last = now;
  if (now - report >= 10000) {
    report = now;
    healthApiReportLoopWorst(worst);
    if (worst > 80) {
      DIAG_EVENT("LOOP_LATENCY_HIGH", "warn", "Core 1 loop() exceeded 80 ms");
    }
    Serial.printf("[diag] loop: worst %u ms in 10 s\n", (unsigned)worst);
    worst = 0;
  }
}

void loop() {
  loopTiming();
  otaHandle();
  healthApiHandle();
  // Boot grace: Wi-Fi, NTP time and the first backend poll need a while, so no red LEDs yet.
  statusLedsTick(otaProgress() >= 0, millis() >= LED_FAULT_GRACE_MS && healthHasFault());
  M5.update();
  buttonsUpdate();
  serialTest();
  maintenanceKey();

  if (netTakeOpening()) {
    lockOpen();
    M5.Speaker.tone(2200, 120);
    M5.Power.setVibration(120);
    vibrationOff = millis() + 250;
    openCount++;
    lastOpenAt = time(nullptr);
    uiWake();
    Serial.println("[box] opening");
  }

  lockTick();
  if (vibrationOff && (int32_t)(millis() - vibrationOff) >= 0) {
    M5.Power.setVibration(0);
    vibrationOff = 0;
  }

  UiInput in;
  in.net = netStatus();
  in.paidOpen = lockIsHeld();
  in.manualOpen = lockIsManual();
  in.openCount = openCount;
  in.lastOpenAt = lastOpenAt;
  uiFrame(in);
  delay(4);
}
