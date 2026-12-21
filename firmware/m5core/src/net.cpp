// Red de la caja, en su propia tarea.
//
// La apertura la decide siempre Pasele: la caja solo obedece cuando una consulta firmada le entrega
// una apertura pagada. AWS IoT (MQTT) solo avisa "consulta ya": el mensaje no abre nada por sí mismo.
// Si MQTT se cae, la consulta periódica sigue funcionando.
#include "net.h"
#include "ota.h"

#include <PubSubClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiMulti.h>
#include <atomic>
#include <time.h>

#include "config.h"
#include "device_api.h"
#include "roots.h"
#include "secrets.h"

namespace {

WiFiMulti wifiMulti;
WiFiClientSecure mqttNet;
PubSubClient mqtt(mqttNet);
String nudgeTopic;
String statusTopic;

SemaphoreHandle_t guard;
NetStatus shared;
std::atomic<int> openings{0};

bool pollNow = false;
uint32_t lastPoll = 0, lastMqttTry = 0, lastPublish = 0;

bool timeOk() { return time(nullptr) > 1700000000; }

void onMessage(char*, uint8_t*, unsigned int) {
  // El contenido no importa y no tiene autoridad: solo adelanta la consulta firmada.
  pollNow = true;
}

void connectMqtt() {
  lastMqttTry = millis();
  if (!mqtt.connect(THING_NAME)) {
    char tlsError[96] = "";
    mqttNet.lastError(tlsError, sizeof tlsError);
    Serial.printf("[mqtt] connect failed: state=%d tls=\"%s\"\n", mqtt.state(), tlsError);
    return;
  }
  Serial.println("[mqtt] connected to IoT");
  mqtt.subscribe(nudgeTopic.c_str());
  mqtt.publish(statusTopic.c_str(), (String("{\"event\":\"online\",\"fw\":\"") + FW_VERSION + "\"}").c_str());
  pollNow = true;  // por si se pagó mientras estaba desconectada
}

void poll() {
  lastPoll = millis();
  pollNow = false;
  const PollResult result = pollUnlock();
  Serial.printf("[iot] poll: %s, openings=%d\n", describePoll(result.httpCode).c_str(), result.openCount);
  if (result.httpCode == 200 && result.openCount > 0) openings.fetch_add(1);

  xSemaphoreTake(guard, portMAX_DELAY);
  shared.lastHttp = result.httpCode;
  shared.lastPollMs = lastPoll ? lastPoll : 1;
  xSemaphoreGive(guard);
}

void publishStatus() {
  NetStatus s;
  s.configured = sizeof(WIFI_NETWORKS) > 0;
  s.wifi = WiFi.status() == WL_CONNECTED;
  s.timeOk = timeOk();
  s.mqtt = mqtt.connected();
  if (s.wifi) {
    strlcpy(s.ssid, WiFi.SSID().c_str(), sizeof s.ssid);
    strlcpy(s.ip, WiFi.localIP().toString().c_str(), sizeof s.ip);
    s.rssi = WiFi.RSSI();
  }
  xSemaphoreTake(guard, portMAX_DELAY);
  s.lastHttp = shared.lastHttp;
  s.lastPollMs = shared.lastPollMs;
  shared = s;
  xSemaphoreGive(guard);
}

void netTask(void*) {
  uint32_t lastWifiState = 0;
  for (;;) {
    const bool wifi = WiFi.status() == WL_CONNECTED;
    if (!wifi) {
      wifiMulti.run();  // bloquea unos segundos: por eso vive en esta tarea
    }
    if (wifi != (bool)lastWifiState) {
      lastWifiState = wifi;
      Serial.printf("[wifi] %s\n", wifi ? (String("connected to ") + WiFi.SSID() + " (" + WiFi.localIP().toString() + ")").c_str() : "disconnected");
    }

    static bool hadTime = false;
    if (!hadTime && timeOk()) {
      hadTime = true;
      Serial.println("[time] synced");
    }

    // Durante una actualización OTA no se consulta: el ancho de banda y la memoria son para el firmware nuevo.
    if (wifi && timeOk() && otaProgress() < 0) {
      const uint32_t now = millis();
      if (!mqtt.connected() && now - lastMqttTry > MQTT_RETRY_MS) connectMqtt();
      mqtt.loop();
      const uint32_t every = mqtt.connected() ? POLL_MQTT_UP_MS : POLL_MQTT_DOWN_MS;
      if (pollNow || now - lastPoll >= every) poll();
    }

    if (millis() - lastPublish > 150) {
      lastPublish = millis();
      publishStatus();
    }
    vTaskDelay(pdMS_TO_TICKS(20));
  }
}

}  // namespace

void netBegin() {
  guard = xSemaphoreCreateMutex();
  nudgeTopic = String("pasele/devices/") + DEVICE_ID + "/nudge";
  statusTopic = String("pasele/devices/") + DEVICE_ID + "/status";

  mqttNet.setCACert(AWS_ROOT_CA);
  mqttNet.setCertificate(DEVICE_CERT);
  mqttNet.setPrivateKey(DEVICE_KEY);
  mqtt.setServer(AWS_IOT_ENDPOINT, 8883);
  mqtt.setCallback(onMessage);
  mqtt.setBufferSize(512);
  mqtt.setKeepAlive(60);

  WiFi.mode(WIFI_STA);
  for (const WifiNetwork& n : WIFI_NETWORKS) wifiMulti.addAP(n.ssid, n.pass);
  // Hora de Ciudad de México (sin horario de verano desde 2022).
  configTzTime("CST6", "pool.ntp.org", "time.google.com");

  xTaskCreatePinnedToCore(netTask, "net", 16384, nullptr, 1, nullptr, 0);
}

NetStatus netStatus() {
  NetStatus copy;
  xSemaphoreTake(guard, portMAX_DELAY);
  copy = shared;
  xSemaphoreGive(guard);
  return copy;
}

bool netTakeOpening() {
  int n = openings.load();
  while (n > 0 && !openings.compare_exchange_weak(n, n - 1)) {
  }
  return n > 0;
}
