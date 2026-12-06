CREATE TYPE "public"."activation_category" AS ENUM('source', 'channel');
CREATE TYPE "public"."auth_type" AS ENUM('none', 'bearer', 'api_key', 'basic', 'oauth2', 'custom_headers', 'mtls');
CREATE TYPE "public"."connection_category" AS ENUM('source', 'channel', 'llm');
CREATE TYPE "public"."delivery_status" AS ENUM('pending', 'sent', 'failed', 'suppressed');
CREATE TYPE "public"."health_status" AS ENUM('unknown', 'healthy', 'degraded', 'unhealthy');
CREATE TYPE "public"."incident_status" AS ENUM('open', 'acknowledged', 'resolved');
CREATE TYPE "public"."run_mode" AS ENUM('live', 'scheduled', 'historical');
CREATE TYPE "public"."run_status" AS ENUM('queued', 'running', 'completed', 'failed', 'cancelled');
CREATE TYPE "public"."schedule_mode" AS ENUM('anomaly_only', 'always_llm', 'digest');
CREATE TYPE "public"."severity" AS ENUM('ok', 'info', 'warning', 'critical');

CREATE TABLE IF NOT EXISTS "connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plugin_type" text NOT NULL,
	"category" "connection_category" NOT NULL,
	"name" text NOT NULL,
	"auth_type" "auth_type" DEFAULT 'none' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_ciphertext" text,
	"secret_iv" text,
	"secret_tag" text,
	"health_status" "health_status" DEFAULT 'unknown' NOT NULL,
	"health_message" text,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "activations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plugin_type" text NOT NULL,
	"category" "activation_category" NOT NULL,
	"connection_id" uuid REFERENCES "connections"("id") ON DELETE SET NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"local_only_llm" boolean DEFAULT false NOT NULL,
	"scope_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"timeout_ms" integer DEFAULT 5000 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"cron" text NOT NULL,
	"target_activation_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"target_tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"lookback_seconds" integer DEFAULT 300 NOT NULL,
	"mode" "schedule_mode" DEFAULT 'anomaly_only' NOT NULL,
	"channel_activation_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"llm_connection_id" uuid REFERENCES "connections"("id") ON DELETE SET NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mode" "run_mode" NOT NULL,
	"trigger_source" text NOT NULL,
	"schedule_id" uuid REFERENCES "schedules"("id") ON DELETE SET NULL,
	"prompt" text,
	"window_from" timestamp with time zone NOT NULL,
	"window_to" timestamp with time zone NOT NULL,
	"status" "run_status" DEFAULT 'queued' NOT NULL,
	"overall_severity" "severity" DEFAULT 'ok' NOT NULL,
	"duration_ms" integer,
	"llm_provider" text,
	"llm_model" text,
	"token_usage" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);

CREATE TABLE IF NOT EXISTS "snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE,
	"activation_id" uuid NOT NULL REFERENCES "activations"("id") ON DELETE CASCADE,
	"window_from" timestamp with time zone NOT NULL,
	"window_to" timestamp with time zone NOT NULL,
	"severity" "severity" DEFAULT 'ok' NOT NULL,
	"signals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"metadata" jsonb,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE,
	"fingerprint" text NOT NULL,
	"severity" "severity" NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"root_cause" text NOT NULL,
	"confidence" text DEFAULT 'medium' NOT NULL,
	"affected_components" text[] DEFAULT '{}'::text[] NOT NULL,
	"timeline" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recommendations" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" "incident_status" DEFAULT 'open' NOT NULL,
	"acknowledged_by" text,
	"acknowledged_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "channel_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_activation_id" uuid NOT NULL REFERENCES "activations"("id") ON DELETE CASCADE,
	"external_chat_id" text NOT NULL,
	"external_thread_id" text NOT NULL,
	"incident_id" uuid REFERENCES "incidents"("id") ON DELETE SET NULL,
	"last_run_id" uuid REFERENCES "runs"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "notification_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL REFERENCES "incidents"("id") ON DELETE CASCADE,
	"channel_activation_id" uuid NOT NULL REFERENCES "activations"("id") ON DELETE CASCADE,
	"status" "delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"external_message_id" text,
	"external_thread_id" text,
	"error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "connections_name_idx" ON "connections" USING btree ("name");
CREATE INDEX IF NOT EXISTS "connections_category_type_idx" ON "connections" USING btree ("category","plugin_type");
CREATE UNIQUE INDEX IF NOT EXISTS "activations_name_idx" ON "activations" USING btree ("name");
CREATE INDEX IF NOT EXISTS "activations_category_enabled_idx" ON "activations" USING btree ("category","enabled");
CREATE INDEX IF NOT EXISTS "activations_connection_idx" ON "activations" USING btree ("connection_id");
CREATE UNIQUE INDEX IF NOT EXISTS "schedules_name_idx" ON "schedules" USING btree ("name");
CREATE INDEX IF NOT EXISTS "runs_created_at_idx" ON "runs" USING btree ("created_at");
CREATE INDEX IF NOT EXISTS "runs_mode_created_at_idx" ON "runs" USING btree ("mode","created_at");
CREATE INDEX IF NOT EXISTS "snapshots_activation_window_idx" ON "snapshots" USING btree ("activation_id","window_to");
CREATE INDEX IF NOT EXISTS "snapshots_run_idx" ON "snapshots" USING btree ("run_id");
CREATE INDEX IF NOT EXISTS "incidents_fingerprint_status_idx" ON "incidents" USING btree ("fingerprint","status");
CREATE INDEX IF NOT EXISTS "incidents_created_at_idx" ON "incidents" USING btree ("created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "channel_threads_lookup_idx" ON "channel_threads" USING btree ("channel_activation_id","external_chat_id","external_thread_id");
CREATE INDEX IF NOT EXISTS "notification_deliveries_incident_idx" ON "notification_deliveries" USING btree ("incident_id");
