#pragma once
#include <Arduino.h>
#include <time.h>

#include "net.h"

struct UiInput {
  NetStatus net;
  bool paidOpen = false;         // abierta por un pago, espera un toque al botón central
  bool manualOpen = false;       // abierta con la llave de mantenimiento
  uint32_t openCount = 0;        // aperturas desde que se encendió
  time_t lastOpenAt = 0;         // 0: aún ninguna
};

void uiBegin();
void uiWake();                // enciende la pantalla (por ejemplo, al abrir)
void uiFrame(const UiInput&);  // llamar en cada vuelta de loop(); marca su propio ritmo
