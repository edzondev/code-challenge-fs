export class InvalidTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTransitionError';
  }
}

export class CallNotFoundError extends Error {
  constructor(callId: string) {
    super(`Call not found: ${callId}`);
    this.name = 'CallNotFoundError';
  }
}
