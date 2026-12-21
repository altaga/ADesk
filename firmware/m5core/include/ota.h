#pragma once
#include <Arduino.h>

// Actualización del firmware por Wi-Fi (ArduinoOTA, puerto 3232, nombre "caja-pasele").
// Solo se activa si secrets.h define OTA_PASSWORD con al menos 16 caracteres; si no, no escucha nada.
void otaHandle();      // llamar en cada vuelta de loop(); arranca solo cuando hay Wi-Fi
bool otaEnabled();     // hay contraseña válida y ya escucha
int otaProgress();     // -1 sin actualización en curso; 0..100 mientras se recibe
