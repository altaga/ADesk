#include "lock.h"

#ifndef LOCK_DIGITAL  // con -DLOCK_DIGITAL la chapa es una señal HIGH/LOW (src/lock_digital.cpp)

#include <esp_attr.h>
#include <esp_system.h>
#include <driver/gpio.h>
#include <driver/ledc.h>
#include <soc/ledc_struct.h>

#include "config.h"
#include "health_api.h"

// El servo va de una posición a otra de grado en grado (SERVO_STEP_MS por grado) para no jalar un pico de
// corriente al arrancar. Los destinos solo pueden ser abierta o cerrada, y el recorrido nunca sale de ese rango.
// El último ángulo enviado se guarda en la memoria RTC (RAM que sobrevive a los reinicios por software y no se
// desgasta; no se escribe nada en la flash). Al reiniciar, el primer pulso es ese ángulo. Tras un apagado completo
// no hay registro y se supone cerrada. Si el ángulo quedó fuera del rango (por ejemplo, al cambiar la calibración),
// el rango se amplía solo para regresar de grado en grado hasta abierta o cerrada; nunca para ir hacia afuera.
//
// Sin brincos: la señal se genera con el LEDC del ESP32 y el ancho de pulso se fija ANTES de conectar el pin, así
// el primer pulso ya es el ángulo correcto. (ESP32Servo, al reconectar, mandaba primero 1500 µs = 90°.)
// Sin señal, el pin queda en bajo y trabado por hardware (gpio_hold_en): la retención sobrevive a los reinicios
// por software (OTA, vigilante, esp_restart), así que ni el reinicio ni el gestor de arranque lo dejan flotar.
// Solo un arranque en frío (sin batería ni USB) parte con el pin flotando: eso lo resuelve una resistencia de 10 kΩ
// a tierra en la señal.
//
// Los 5 V del Port A quedan siempre encendidos: apagarlos y encenderlos para cada movimiento hacía un pico de
// corriente (elevador + servo) que reiniciaba la Core2.
namespace {
enum class State { Closed, Open, Closing, Manual };

constexpr int LOW_DEG = SERVO_OPEN_DEG < SERVO_CLOSED_DEG ? SERVO_OPEN_DEG : SERVO_CLOSED_DEG;
constexpr int HIGH_DEG = SERVO_OPEN_DEG < SERVO_CLOSED_DEG ? SERVO_CLOSED_DEG : SERVO_OPEN_DEG;

constexpr uint8_t CHANNEL = 14;     // LEDC de baja velocidad, temporizador 3: no lo usa nada más
constexpr uint8_t BITS = 16;
constexpr uint32_t PERIOD_US = 20000;  // 50 Hz
constexpr int MIN_US = 500, MAX_US = 2400;  // mismo mapeo que antes: 0° = 500 µs, 180° = 2400 µs

bool attached = false;
State state = State::Closed;
int lowLimit = LOW_DEG, highLimit = HIGH_DEG;  // rango permitido ahora mismo (ver arriba)
int pos = SERVO_CLOSED_DEG;     // último ángulo enviado (al encender: el de la memoria RTC)

// Memoria RTC: no se borra en un reinicio por software. La marca distingue un registro válido de basura.
constexpr uint32_t RTC_MARK = 0x5E5A0C1A;
RTC_NOINIT_ATTR uint32_t rtcMark;
RTC_NOINIT_ATTR int32_t rtcPos;
int target = SERVO_CLOSED_DEG;  // a dónde va
uint32_t lastStep = 0;
uint32_t arrivedAt = 0;         // millis() al llegar; 0 = en camino
uint32_t settleMs = SERVO_SETTLE_MS;  // cuánto se sostiene la señal al llegar antes de soltarla

void savePos() {
  rtcPos = pos;
  rtcMark = RTC_MARK ^ (uint32_t)pos;
}

// Pin en bajo y trabado. Con la retención puesta, cambiar la configuración del pin no tiene efecto.
void holdLow() {
  gpio_hold_dis((gpio_num_t)SERVO_PIN);
  gpio_set_level((gpio_num_t)SERVO_PIN, 0);
  gpio_set_direction((gpio_num_t)SERVO_PIN, GPIO_MODE_OUTPUT);
  gpio_set_level((gpio_num_t)SERVO_PIN, 0);
  gpio_hold_en((gpio_num_t)SERVO_PIN);
}

// Lo primero que corre del programa, antes de setup() y de cualquier librería.
__attribute__((constructor(101))) void servoPinLowAtBoot() {
  holdLow();
}

uint32_t dutyFor(int degrees) {
  const uint32_t us = MIN_US + (uint32_t)(MAX_US - MIN_US) * degrees / 180;
  return us * ((1u << BITS) - 1) / PERIOD_US;
}

// Espera (máx. un periodo, 20 ms) a que el contador del PWM esté lejos del pulso alto.
void waitLowPhase(uint32_t duty) {
  constexpr uint8_t GROUP = CHANNEL / 8, TIMER = (CHANNEL / 2) % 4;
  const uint32_t top = 1u << BITS;
  const uint32_t from = duty + top / 20, to = top - top / 20;  // 1 ms de margen a cada lado
  const uint32_t start = micros();
  while (micros() - start < PERIOD_US) {
    const uint32_t cnt = LEDC.timer_group[GROUP].timer[TIMER].value.timer_cnt;
    if (cnt > from && cnt < to) return;
  }
}

void write(int degrees) {
  if (degrees < lowLimit || degrees > highLimit) return;  // fuera del rango permitido: nunca
  const uint32_t duty = dutyFor(degrees);
  ledcWrite(CHANNEL, duty);
  pos = degrees;
  savePos();
  if (!attached) {
    // El ancho nuevo no se aplica hasta el siguiente ciclo, y ledcAttachPin() copia el ancho ACTIVO del hardware:
    // sin esperar, la conexión tomaba el valor viejo (0 = sin pulsos al arrancar) y el primer pulso real llegaba
    // un paso después, con un salto. Se espera a que el hardware tenga este ancho (máx. dos ciclos).
    const auto mode = (ledc_mode_t)(CHANNEL / 8);
    const auto ch = (ledc_channel_t)(CHANNEL % 8);
    const uint32_t start = micros();
    while (ledc_get_duty(mode, ch) != duty && micros() - start < 2 * PERIOD_US) delayMicroseconds(200);
    gpio_hold_dis((gpio_num_t)SERVO_PIN);
    // Se conecta solo en la parte baja del ciclo: a mitad de un pulso, el servo vería un pulso recortado.
    waitLowPhase(duty);
    ledcAttachPin(SERVO_PIN, CHANNEL);
    ledcWrite(CHANNEL, duty);  // por si acaso: mismo valor, no cambia nada si ya estaba bien
    attached = true;
    if (ledc_get_duty(mode, ch) != duty) {
      Serial.println("[servo] warning: pulse width mismatch on attach");
      DIAG_EVENT("SERVO_PULSE_MISMATCH", "warn", "LEDC duty mismatch when attaching servo pin");
    }
  }
}

void release() {
  if (!attached) return;
  ledcDetachPin(SERVO_PIN);
  attached = false;
  holdLow();  // sin pulsos y sin flotar: el servo se queda quieto
  savePos();
}

// Empieza a moverse hacia abierta o cerrada; cualquier otro destino se rechaza.
void goTo(int degrees) {
  if (degrees != SERVO_OPEN_DEG && degrees != SERVO_CLOSED_DEG) return;
  // Si la señal estaba suelta, el servo sigue donde quedó: el primer pulso repite esa posición, sin brinco.
  if (!attached) write(pos);
  target = degrees;
  lastStep = millis();
  arrivedAt = 0;
}
}  // namespace

void lockQuietPin() {
  if (!attached) holdLow();
}

void lockFreeze() {
  // Antes de un reinicio (OTA): suelta la señal donde esté y traba el pin en bajo. El servo se queda en su lugar.
  release();
}

void lockBegin() {
  // Antes de M5.begin() el pin ya está en bajo y trabado; aquí, con todo listo, se lleva al ángulo de arranque.
  lockQuietPin();
  ledcSetup(CHANNEL, 1000000 / PERIOD_US, BITS);
  state = State::Closed;
  const bool known = rtcMark == (RTC_MARK ^ (uint32_t)rtcPos) && rtcPos >= 0 && rtcPos <= 180;
  const esp_reset_reason_t why = esp_reset_reason();
  int start;
  if (known) start = rtcPos;
  else if (why == ESP_RST_POWERON || why == ESP_RST_BROWNOUT) start = SERVO_CLOSED_DEG;  // apagado completo
  else start = SERVO_LEGACY_CLOSED_DEG;  // reinicio por software sin registro: viene de una versión anterior
  pos = target = start;
  lowLimit = start < LOW_DEG ? start : LOW_DEG;
  highLimit = start > HIGH_DEG ? start : HIGH_DEG;
  savePos();
  Serial.printf("[servo] starting at %d degrees%s (open %d, closed %d)\n", start, known ? "" : " (assumed)",
                SERVO_OPEN_DEG, SERVO_CLOSED_DEG);

  // Al encender, el servo va siempre a SERVO_BOOT_DEG y se sostiene SERVO_BOOT_HOLD_MS para asegurar que llegó.
  // Si se sabe dónde quedó (reinicio por software), llega de grado en grado; en un arranque en frío recibe el pulso
  // directo (no hay desde dónde ir de grado en grado).
  if (SERVO_BOOT_DEG < lowLimit) lowLimit = SERVO_BOOT_DEG;
  if (SERVO_BOOT_DEG > highLimit) highLimit = SERVO_BOOT_DEG;
  state = State::Closing;
  settleMs = SERVO_BOOT_HOLD_MS;
  if (!known) {
    pos = SERVO_BOOT_DEG;  // el primer pulso es directo el de arranque
    savePos();
  }
  write(pos);  // conecta la señal donde está (o directo en el ángulo de arranque)
  target = SERVO_BOOT_DEG;
  lastStep = millis();
  arrivedAt = pos == target ? (millis() ? millis() : 1) : 0;
  Serial.printf("[servo] boot: move to %d degrees and hold %u ms\n", SERVO_BOOT_DEG, (unsigned)SERVO_BOOT_HOLD_MS);
}

void lockOpen() {
  // Apertura por pago: queda abierta hasta que alguien pulse el botón central (lockClose).
  if (state == State::Manual || state == State::Open) return;  // ya está abierta
  goTo(SERVO_OPEN_DEG);
  state = State::Open;
}

void lockClose() {
  if (state != State::Open) return;
  goTo(SERVO_CLOSED_DEG);
  state = State::Closing;
}

void lockTick() {
  const uint32_t now = millis();
  if (pos != target && now - lastStep >= SERVO_STEP_MS) {
    lastStep = now;
    write(pos + (target > pos ? 1 : -1));
    if (pos == target) {
      arrivedAt = now ? now : 1;
      // Llegó: el rango vuelve a ser abierta–cerrada, más el punto donde está (por si es el de arranque).
      lowLimit = pos < LOW_DEG ? pos : LOW_DEG;
      highLimit = pos > HIGH_DEG ? pos : HIGH_DEG;
      savePos();
    }
  }
  if (state == State::Closing && pos == target && arrivedAt && now - arrivedAt >= settleMs) {
    release();  // sin señal no zumba ni se calienta; el pin queda en bajo y trabado
    settleMs = SERVO_SETTLE_MS;
    state = State::Closed;
  }
}

bool lockIsOpen() { return state != State::Closed; }

bool lockIsHeld() { return state == State::Open; }

void lockToggleManual() {
  if (state == State::Manual) {
    goTo(SERVO_CLOSED_DEG);
    state = State::Closing;
  } else {
    goTo(SERVO_OPEN_DEG);
    state = State::Manual;
  }
}

bool lockIsManual() { return state == State::Manual; }

#endif  // LOCK_DIGITAL
