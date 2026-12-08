/** Narrow port used by HostTokenService; deliberately not the 97-member PlatformStore. */
export const HOST_TOKEN_STORE = Symbol('HOST_TOKEN_STORE');

export interface HostTokenStore {
    getHostRuntime(hostId: string, runtimeId: string): Promise<any>;
    getConsumer(id: string): Promise<any>;
    createHostToken(token: any): Promise<any>;
    getHostTokenByHash(tokenHash: string): Promise<any>;
    touchHostToken(tokenId: string): Promise<any>;
    revokeHostToken(hostId: string, runtimeId: string, tokenId: string): Promise<any>;
}
