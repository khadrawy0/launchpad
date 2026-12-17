// An error the person can fix (bad name, bad zip, ...). Shown as-is in the UI.
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
