CREATE SCHEMA IF NOT EXISTS "epcis";
--> statement-breakpoint
CREATE TABLE "epcis"."api_clients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"source_systems" text[] DEFAULT '{}'::text[] NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_clients_key_prefix_unique" UNIQUE("key_prefix")
);
--> statement-breakpoint
CREATE TABLE "epcis"."audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_id" text NOT NULL,
	"principal_kind" text,
	"principal_id" text,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"status" integer NOT NULL,
	"ip" text,
	"outcome" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epcis"."capture_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_system" text NOT NULL,
	"client_id" text NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "epcis"."edges" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"src" uuid NOT NULL,
	"dst" uuid NOT NULL,
	"type" text NOT NULL,
	"props" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epcis"."epcis_events" (
	"pk" bigserial PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"event_hash" text NOT NULL,
	"event_type" text NOT NULL,
	"event_time" timestamp with time zone NOT NULL,
	"event_time_zone_offset" text NOT NULL,
	"record_time" timestamp with time zone DEFAULT now() NOT NULL,
	"biz_step" text,
	"disposition" text,
	"read_point" text,
	"biz_location" text,
	"source_system" text NOT NULL,
	"document" jsonb NOT NULL,
	"capture_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epcis"."event_epcs" (
	"event_pk" bigint NOT NULL,
	"epc" text NOT NULL,
	"field" text NOT NULL,
	CONSTRAINT "event_epcs_event_pk_epc_field_pk" PRIMARY KEY("event_pk","epc","field")
);
--> statement-breakpoint
CREATE TABLE "epcis"."nodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"key" text NOT NULL,
	"props" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_system" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epcis"."rate_limits" (
	"bucket" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rate_limits_bucket_window_start_pk" PRIMARY KEY("bucket","window_start")
);
--> statement-breakpoint
CREATE TABLE "epcis"."rca_analyses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"problem_node_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"source_system" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epcis"."saved_queries" (
	"name" text PRIMARY KEY NOT NULL,
	"query" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "epcis"."edges" ADD CONSTRAINT "edges_src_nodes_id_fk" FOREIGN KEY ("src") REFERENCES "epcis"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "epcis"."edges" ADD CONSTRAINT "edges_dst_nodes_id_fk" FOREIGN KEY ("dst") REFERENCES "epcis"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "epcis"."event_epcs" ADD CONSTRAINT "event_epcs_event_pk_epcis_events_pk_fk" FOREIGN KEY ("event_pk") REFERENCES "epcis"."epcis_events"("pk") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "epcis"."rca_analyses" ADD CONSTRAINT "rca_analyses_problem_node_id_nodes_id_fk" FOREIGN KEY ("problem_node_id") REFERENCES "epcis"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_at_idx" ON "epcis"."audit_log" USING btree ("at");--> statement-breakpoint
CREATE INDEX "audit_log_principal_idx" ON "epcis"."audit_log" USING btree ("principal_id","at");--> statement-breakpoint
CREATE INDEX "capture_jobs_status_idx" ON "epcis"."capture_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "edges_src_dst_type_uq" ON "epcis"."edges" USING btree ("src","dst","type");--> statement-breakpoint
CREATE INDEX "edges_src_type_idx" ON "epcis"."edges" USING btree ("src","type");--> statement-breakpoint
CREATE INDEX "edges_dst_type_idx" ON "epcis"."edges" USING btree ("dst","type");--> statement-breakpoint
CREATE UNIQUE INDEX "epcis_events_event_id_uq" ON "epcis"."epcis_events" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "epcis_events_event_time_idx" ON "epcis"."epcis_events" USING btree ("event_time");--> statement-breakpoint
CREATE INDEX "epcis_events_record_time_idx" ON "epcis"."epcis_events" USING btree ("record_time","pk");--> statement-breakpoint
CREATE INDEX "epcis_events_biz_step_idx" ON "epcis"."epcis_events" USING btree ("biz_step");--> statement-breakpoint
CREATE INDEX "epcis_events_biz_location_idx" ON "epcis"."epcis_events" USING btree ("biz_location");--> statement-breakpoint
CREATE INDEX "epcis_events_source_system_idx" ON "epcis"."epcis_events" USING btree ("source_system","pk");--> statement-breakpoint
CREATE INDEX "epcis_events_hash_idx" ON "epcis"."epcis_events" USING btree ("event_hash");--> statement-breakpoint
CREATE INDEX "epcis_events_document_gin" ON "epcis"."epcis_events" USING gin ("document" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "event_epcs_epc_idx" ON "epcis"."event_epcs" USING btree ("epc","event_pk");--> statement-breakpoint
CREATE UNIQUE INDEX "nodes_key_uq" ON "epcis"."nodes" USING btree ("key");--> statement-breakpoint
CREATE INDEX "nodes_label_idx" ON "epcis"."nodes" USING btree ("label");--> statement-breakpoint
CREATE INDEX "nodes_props_gin" ON "epcis"."nodes" USING gin ("props" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "rate_limits_window_idx" ON "epcis"."rate_limits" USING btree ("window_start");--> statement-breakpoint
CREATE INDEX "rca_source_system_idx" ON "epcis"."rca_analyses" USING btree ("source_system","created_at");