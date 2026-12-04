-- Aristas únicas por sistema origen: el mismo vínculo (p. ej. CHILD_OF) registrado por dos
-- sistemas se guarda dos veces, cada uno visible solo para su sistema (autorización por objeto).
-- El código usa `ON CONFLICT DO NOTHING` sin columnas, compatible con el índice viejo y el nuevo.
ALTER TABLE "epcis"."edges" ADD CONSTRAINT "edges_src_dst_type_source_uq" UNIQUE NULLS NOT DISTINCT("src","dst","type","source_system");--> statement-breakpoint
DROP INDEX IF EXISTS "epcis"."edges_src_dst_type_uq";
