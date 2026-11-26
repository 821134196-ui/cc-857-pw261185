export class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class ConstraintViolationError extends Error {
  constructor(violations, report) {
    super(`约束校验失败：${violations.length} 个违规`);
    this.name = 'ConstraintViolationError';
    this.code = 'CONSTRAINT_VIOLATION';
    this.status = 422;
    this.violations = violations;
    this.report = report;
  }
}

export class SimulatedCrashError extends Error {
  constructor(message, partialEvents) {
    super(message);
    this.name = 'SimulatedCrashError';
    this.code = 'SIMULATED_CRASH';
    this.partialEvents = partialEvents;
  }
}
