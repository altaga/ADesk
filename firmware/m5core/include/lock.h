#pragma once
#include <Arduino.h>

// Chapa con servo. Sin bloqueos; la señal del servo se suelta al terminar de cerrar.
void lockQuietPin();             // pin del servo en bajo: lo primero del arranque, antes de M5.begin()
void lockFreeze();               // antes de reiniciar (OTA): pin en bajo y trabado, el servo no se mueve
void lockBegin();                // deja la tapa cerrada y suelta el servo
void lockOpen();                 // apertura por pago: queda abierta hasta lockClose()
void lockClose();                // cierra una apertura por pago (botón central, un toque)
void lockTick();                 // llamar en cada vuelta de loop()
bool lockIsOpen();
bool lockIsHeld();               // abierta por pago, esperando el botón central

// Llave de mantenimiento: alterna abierta/cerrada sin pago. La abierta manual no se cierra sola.
void lockToggleManual();
bool lockIsManual();
