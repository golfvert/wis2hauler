// Narrow MQTT client surface the pipeline actually uses, kept
// separate from the real mqtt.js client so ingest.ts/consumer.ts can
// be unit tested against a fake in-memory broker instead of a live
// one — same reasoning as subscriber/store.ts's SubscriberStore.
export interface MqttLike {
	/** qos: subscriber.mqtt.qos; the wrapper defaults to DEFAULT_SUBSCRIBE_QOS when omitted. */
	subscribe(topics: readonly string[], qos?: 0 | 1 | 2): Promise<void>;
	unsubscribe(topics: readonly string[]): Promise<void>;
	onMessage(handler: (topic: string, payload: Buffer) => void): void;
	publish(topic: string, payload: string): Promise<void>;
	end(): Promise<void>;
}
