// mohub service 域导出（M1）。
export {
  WorkBuddyAdapter,
  workbuddyPaths,
  readHeartbeats,
  readDisplayNames,
  readRecentSessions,
  resolveExeFromRegistry,
  ACTIVE_THRESHOLD_MS,
  HEARTBEAT_FRESH_MS,
  type WorkbuddyPaths,
  type WorkbuddyHeartbeat,
  type WorkbuddySessionRow,
} from './adapters/workbuddy.ts';
