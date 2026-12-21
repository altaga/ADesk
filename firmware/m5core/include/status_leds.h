#pragma once
#include <Arduino.h>

// LEDs laterales SK6812 de la base M5GO Bottom2 / Core2 AWS (GPIO 25).
// - Latido amarillo: actualización OTA en curso.
// - Latido rojo: fallo activo reportado por el subsistema de salud.
// - Apagados: dispositivo sano.

void statusLedsBegin();
void statusLedsTick(bool otaActive, bool hasFault);
