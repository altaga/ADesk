#include "status_leds.h"

#include <Adafruit_NeoPixel.h>
#include <math.h>

#include "config.h"

namespace {
Adafruit_NeoPixel strip(LED_BAR_COUNT, LED_BAR_PIN, NEO_GRB + NEO_KHZ800);

enum class LedMode : uint8_t { Off, FaultRed, OtaYellow };

LedMode currentMode = LedMode::Off;
uint32_t lastFrameMs = 0;

// Latido suave (doble pulso cardiaco en ciclo de ~1.4 s) devuelto en [0.06, 1.0].
float heartbeatLevel(uint32_t nowMs) {
  const float phase = (float)(nowMs % 1400U) / 1400.0f;
  // Primer pulso fuerte (~0.18), segundo pulso medio (~0.36), reposo suave el resto.
  const float p1 = expf(-powf((phase - 0.18f) / 0.065f, 2.0f));
  const float p2 = 0.65f * expf(-powf((phase - 0.36f) / 0.075f, 2.0f));
  const float v = p1 + p2;
  const float clamped = v > 1.0f ? 1.0f : v;
  return 0.06f + 0.94f * clamped;
}

void fillAll(uint8_t r, uint8_t g, uint8_t b) {
  const uint32_t c = strip.Color(r, g, b);
  for (int i = 0; i < LED_BAR_COUNT; ++i) {
    strip.setPixelColor(i, c);
  }
  strip.show();
}
}  // namespace

void statusLedsBegin() {
  strip.begin();
  strip.setBrightness(90);
  strip.clear();
  strip.show();
  currentMode = LedMode::Off;
}

void statusLedsTick(bool otaActive, bool hasFault) {
  const LedMode desired = otaActive ? LedMode::OtaYellow
                        : hasFault  ? LedMode::FaultRed
                                    : LedMode::Off;

  if (desired == LedMode::Off) {
    if (currentMode != LedMode::Off) {
      strip.clear();
      strip.show();
      currentMode = LedMode::Off;
    }
    return;
  }

  const uint32_t now = millis();
  if (desired == currentMode && (now - lastFrameMs) < 30U) {
    return;
  }
  lastFrameMs = now;
  currentMode = desired;

  const float level = heartbeatLevel(now);
  if (desired == LedMode::OtaYellow) {
    fillAll((uint8_t)(255.0f * level), (uint8_t)(175.0f * level), 0);
  } else {
    fillAll((uint8_t)(255.0f * level), 0, 0);
  }
}
