import type { ArvexStatus } from '../../shared/arvexConfig';

export function outputStatus(remote: ArvexStatus, playing: boolean): ArvexStatus {
  if (remote === 'ERROR') return remote;
  if (playing) return 'SPEAKING';
  return remote === 'SPEAKING' ? 'THINKING' : remote;
}
