-- Límite de pantallas por plan, estado de reproducción e historial (solo añade; no borra datos)
ALTER TABLE "memberships" ADD COLUMN "max_concurrent_streams" INTEGER NOT NULL DEFAULT 3
    CONSTRAINT "memberships_max_streams_range" CHECK ("max_concurrent_streams" BETWEEN 1 AND 3);

ALTER TABLE "user_sessions"
    ADD COLUMN "is_playing" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "last_ping" TIMESTAMPTZ(6);

CREATE TABLE "watch_history" (
    "user_id" UUID NOT NULL,
    "episode_id" UUID NOT NULL,
    "progress_seconds" INTEGER NOT NULL DEFAULT 0,
    "duration_seconds" INTEGER NOT NULL DEFAULT 0,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "last_watched_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "watch_history_pkey" PRIMARY KEY ("user_id", "episode_id"),
    CONSTRAINT "watch_history_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "watch_history_episode_id_fkey" FOREIGN KEY ("episode_id") REFERENCES "episodes"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "watch_history_last_watched_at_idx" ON "watch_history"("last_watched_at");
