import { errMsg } from '../api';

export function describeError(e: unknown): string {
  return errMsg(e);
}
