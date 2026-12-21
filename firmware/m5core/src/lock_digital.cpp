#include "lock.h"

#ifdef LOCK_DIGITAL

#include <driver/gpio.h>

#include "config.h"

// Chapa de señal digital: HIGH en SERVO_PIN abre, LOW cierra. El pin arranca en LOW y se traba por hardware
// (gpio_hold_en) para que ni el reinicio ni el gestor de arranque lo dejen flotar ni lo suban. Sin memoria
// RTC ni flash: tras cualquier reinicio la chapa parte cerrada. Solo un arranque en frío (sin batería ni USB)
// deja el pin flotando hasta que corre el programa: una resistencia de 10 kΩ a tierra en la señal lo resuelve.
namespace {
enum class State { Closed, Open, Manual };
State state = State::Closed;

void drive(int level) {
  const auto pin = (gpio_num_t)SERVO_PIN;
  gpio_hold_dis(pin);
  gpio_set_level(pin, level);
  gpio_set_direction(pin, GPIO_MODE_OUTPUT);
  gpio_set_level(pin, level);
  gpio_hold_en(pin);
}

// Lo primero que corre del programa, antes de setup() y de cualquier librería.
__attribute__((constructor(101))) void signalLowAtBoot() { drive(0); }
}  // namespace

void lockQuietPin() { drive(state == State::Closed ? 0 : 1); }

void lockFreeze() {}  // el pin ya está trabado en su nivel actual: el reinicio (OTA) no lo cambia

void lockBegin() {
  state = State::Closed;
  drive(0);
  Serial.printf("[lock] digital signal on GPIO %d: HIGH opens, LOW closes (starts LOW)\n", SERVO_PIN);
}

void lockOpen() {
  if (state != State::Closed) return;
  drive(1);
  state = State::Open;
  Serial.println("[lock] HIGH (open)");
}

void lockClose() {
  if (state != State::Open) return;
  drive(0);
  state = State::Closed;
  Serial.println("[lock] LOW (closed)");
}

void lockTick() {}

bool lockIsOpen() { return state != State::Closed; }

bool lockIsHeld() { return state == State::Open; }

void lockToggleManual() {
  if (state == State::Manual) {
    drive(0);
    state = State::Closed;
  } else {
    drive(1);
    state = State::Manual;
  }
}

bool lockIsManual() { return state == State::Manual; }

#endif  // LOCK_DIGITAL
