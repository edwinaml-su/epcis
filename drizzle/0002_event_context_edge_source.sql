ALTER TABLE "epcis"."edges" ADD COLUMN "source_system" text;--> statement-breakpoint
ALTER TABLE "epcis"."epcis_events" ADD COLUMN "context" jsonb;--> statement-breakpoint
CREATE INDEX "edges_source_system_idx" ON "epcis"."edges" USING btree ("source_system");