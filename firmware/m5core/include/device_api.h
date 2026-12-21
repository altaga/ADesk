#pragma once
#include <Arduino.h>

// Resultado de una consulta firmada a Pasele.
// httpCode < 0: no hubo respuesta (red o TLS). openCount: aperturas entregadas.
struct PollResult {
  int httpCode = -1;
  int openCount = 0;
};

// POST /api/devices/<id>/unlock firmado con Standard Webhooks.
// Pasele entrega cada apertura una sola vez: si openCount > 0, hay que abrir ya.
PollResult pollUnlock();

// Texto corto para la pantalla.
String describePoll(int httpCode);
