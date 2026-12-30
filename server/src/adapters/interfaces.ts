import type { SessionState, Whiteboard } from '@penguin/shared';
export interface DocumentStore {
  list(ownerId: string): Whiteboard[]; get(id: string): Whiteboard | undefined; put(board: Whiteboard): void; delete(id: string): void; clone(board: Whiteboard): Whiteboard;
  getSession(id: string): SessionState | undefined; putSession(session: SessionState): void; listSessions(ownerId: string): SessionState[]; deleteSession(id: string): void;
}
export interface BlobStore { put(bytes: Uint8Array, extension: string): Promise<string>; get(name: string): Promise<Uint8Array | undefined>; delete(name: string): Promise<void> }
export interface RoomCoordinator { broadcast(roomId: string, message: unknown, except?: unknown): void }
