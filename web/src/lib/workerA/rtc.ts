// RTC-AUTO-TURN-1：Worker A 自动 TURN 短期凭据客户端
import type { WorkerATransport } from './transport';
import type { RtcTurnCredentialsResponse, WorkerAClient } from './types';

export function createRtcApi(t: WorkerATransport): Pick<WorkerAClient, 'getRtcTurnCredentials'> {
  return {
    async getRtcTurnCredentials() {
      const data = await t.callWithJwt<{ data: RtcTurnCredentialsResponse }>(
        '/api/local/rtc/turn-credentials',
      );
      return data.data;
    },
  };
}
