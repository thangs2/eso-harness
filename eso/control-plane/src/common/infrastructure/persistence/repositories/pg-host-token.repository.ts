import type { PgPoolService } from '../pg-pool.service.js';
import type { HostTokenStore } from '../../../auth/host-token-store.port.js';

export class PgHostTokenRepository implements HostTokenStore {
    constructor(private readonly pool: PgPoolService) {}

    async getHostRuntime(hostId: string, runtimeId: string): Promise<any> {
        const rows = await this.pool.query(
            `SELECT host_id,runtime_id,runtime_kind,models,default_model,lead_eligible,health,last_heartbeat,remote_url,model_tiers,created_at,updated_at
             FROM platform.host_runtime WHERE host_id=$1 AND runtime_id=$2`,
            [hostId, runtimeId],
        );
        return rows[0] ?? null;
    }

    async getConsumer(id: string): Promise<any> {
        const rows = await this.pool.query('SELECT id FROM platform.consumer WHERE id=$1', [id]);
        return rows[0] ?? null;
    }

    async createHostToken(token: any): Promise<any> {
        const rows = await this.pool.query(
            `INSERT INTO platform.host_token
             (token_id,host_id,runtime_id,consumer_id,role,token_hash,created_at)
             VALUES ($1,$2,$3,$4,'host',$5,COALESCE($6::timestamptz, now()))
             RETURNING token_id,host_id,runtime_id,consumer_id,role,token_hash,created_at,last_used_at,revoked_at`,
            [token.tokenId, token.hostId, token.runtimeId, token.consumerId, token.tokenHash, token.createdAt ?? null],
        );
        return rows[0] ?? null;
    }

    async getHostTokenByHash(tokenHash: string): Promise<any> {
        const rows = await this.pool.query(
            `SELECT token_id,host_id,runtime_id,consumer_id,role,token_hash,created_at,last_used_at,revoked_at
             FROM platform.host_token WHERE token_hash=$1`,
            [tokenHash],
        );
        return rows[0] ?? null;
    }

    async touchHostToken(tokenId: string): Promise<any> {
        const rows = await this.pool.query(
            'UPDATE platform.host_token SET last_used_at=now() WHERE token_id=$1 RETURNING token_id,last_used_at',
            [tokenId],
        );
        return rows[0] ?? null;
    }

    async revokeHostToken(hostId: string, runtimeId: string, tokenId: string): Promise<any> {
        const rows = await this.pool.query(
            `UPDATE platform.host_token SET revoked_at=now()
             WHERE token_id=$1 AND host_id=$2 AND runtime_id=$3 AND revoked_at IS NULL
             RETURNING token_id,host_id,runtime_id,consumer_id,revoked_at`,
            [tokenId, hostId, runtimeId],
        );
        return rows[0] ?? null;
    }
}
