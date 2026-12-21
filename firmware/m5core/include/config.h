#pragma once
#include <Arduino.h>

// Servo (chapa). Aliméntalo con una fuente de 5 V aparte y une su tierra con la de la Core2.
constexpr int SERVO_PIN = 33;  // Port A (Grove), cable amarillo
constexpr int SERVO_CLOSED_DEG = 35;  // calibrado: cerrada
constexpr int SERVO_OPEN_DEG = 12;    // calibrado: abierta. Nunca sale del rango entre abierta y cerrada
// Las versiones 0.2.6 y anteriores cerraban en 45°. Al actualizar desde ellas (reinicio por software sin registro en
// la memoria RTC) se supone que el servo está ahí, para que el primer movimiento no brinque.
constexpr int SERVO_LEGACY_CLOSED_DEG = 45;
// Al encender, el servo va SIEMPRE a este ángulo y se sostiene ahí unos segundos para asegurar que llegó.
constexpr int SERVO_BOOT_DEG = 45;
constexpr uint32_t SERVO_BOOT_HOLD_MS = 3000;
constexpr uint32_t SERVO_STEP_MS = 35;      // 1° cada 35 ms: ~1.2 s de punta a punta, sin picos de corriente
constexpr uint32_t SERVO_SETTLE_MS = 300;   // margen al llegar antes de soltar la señal

// Cada cuánto consulta a Pasele (la consulta firmada es la que consume la apertura).
// Con MQTT conectado basta una red de seguridad lenta: el aviso de AWS la adelanta.
constexpr uint32_t POLL_MQTT_UP_MS = 30000;
constexpr uint32_t POLL_MQTT_DOWN_MS = 3000;

constexpr uint32_t MQTT_RETRY_MS = 5000;
constexpr uint32_t HTTP_TIMEOUT_MS = 8000;

// Barras LED laterales SK6812 (M5GO Bottom2 / Core2 AWS en GPIO 25).
constexpr int LED_BAR_PIN = 25;
constexpr int LED_BAR_COUNT = 10;
// Red fault LEDs stay off this long after boot.
constexpr uint32_t LED_FAULT_GRACE_MS = 60000;

constexpr const char* FW_VERSION = "0.2.18";
