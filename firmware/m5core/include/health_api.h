#pragma once
#include <Arduino.h>

// API HTTP de diagnóstico y salud del M5Stack Core2 (puerto 80, GET /api/health).
// Reporta estado real de memoria, red, lazo, chapa, motivo de reinicio y códigos
// de falla con archivo, línea y función exactos para que ADesk (Jetson) ubique
// el problema sin adivinar.

void healthApiBegin();
void healthApiHandle();
void healthApiReportLoopWorst(uint32_t worstMs);
bool healthHasFault();
void healthApiRecordEvent(const char* code, const char* severity, const char* file, int line, const char* func, const char* detail);

#define DIAG_EVENT(code, severity, detail) \
  healthApiRecordEvent((code), (severity), __FILE__, __LINE__, __func__, (detail))
