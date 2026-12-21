#pragma once
#include <Arduino.h>

// Los tres botones del frente de la Core2 son zonas táctiles, no botones físicos.
// Se leen directo del táctil, sin antirrebote: cuenta cada toque nuevo en la zona, aunque el dedo se deslice.
enum class Front : uint8_t { Left = 0, Center = 1, Right = 2 };

void buttonsUpdate();          // llamar justo después de M5.update(), una vez por vuelta de loop()
bool buttonTapped(Front b);    // true solo en la vuelta en que empezó el toque
