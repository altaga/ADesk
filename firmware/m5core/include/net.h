#pragma once
#include <Arduino.h>

// Estado de la red, copiado de forma segura desde la tarea de red (núcleo 0).
struct NetStatus {
  bool configured = false;  // hay redes Wi-Fi en secrets.h
  bool wifi = false;
  bool timeOk = false;
  bool mqtt = false;
  char ssid[33] = "";
  char ip[16] = "";
  int rssi = 0;
  int lastHttp = 0;         // 0: aún no consulta
  uint32_t lastPollMs = 0;  // millis() de la última consulta; 0 = nunca
};

// Lanza la tarea de red: Wi-Fi, hora, MQTT y consultas a Pasele. Nada de eso bloquea el servo ni la pantalla.
void netBegin();
NetStatus netStatus();

// true una vez por cada apertura que Pasele entregó (ya consumida del lado de Pasele).
bool netTakeOpening();
