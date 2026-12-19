/**
 * Delivery of guest messages (SMS, e-mail, WhatsApp...). The outbox decides WHAT to send and in which order;
 * a sender only delivers one message. `idempotencyKey` is stable per message, so a provider that supports it
 * (most SMS/e-mail APIs do) drops a repeat if we retry after a timeout whose request actually went through.
 */
export interface OutgoingMessage {
  idempotencyKey: string;
  bookingRef: string;
  body: string;
}

export interface MessageSender {
  readonly name: string;
  send(message: OutgoingMessage, signal: AbortSignal): Promise<void>;
}

/** Default for this proof of concept: no real provider, the message is written to the server log. */
export class LogSender implements MessageSender {
  readonly name = "log";
  constructor(private readonly log: (line: string) => void = (line) => console.log(line)) {}
  async send(message: OutgoingMessage): Promise<void> {
    this.log(JSON.stringify({ msg: "guest message", ...message }));
  }
}
