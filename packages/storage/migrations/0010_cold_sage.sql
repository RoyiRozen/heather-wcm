DO $$ BEGIN
 CREATE TYPE "public"."adherence_level" AS ENUM('non_compliant', 'sometimes_compliant', 'compliant', 'unknown');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."depression_severity" AS ENUM('none', 'mild', 'moderate', 'severe', 'unknown');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."financial_strain_level" AS ENUM('none', 'mild', 'moderate', 'severe', 'unknown');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."hf_type" AS ENUM('hfrEF', 'hfpef', 'hfmrEF', 'unknown');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 CREATE TYPE "public"."nyha_class" AS ENUM('I', 'II', 'III', 'IV', 'unknown');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hf_patient_profiles" (
	"patient_id" uuid PRIMARY KEY NOT NULL,
	"profile_id" varchar(50),
	"age" integer,
	"gender" varchar(50),
	"race" varchar(100),
	"ethnicity" varchar(100),
	"primary_language" varchar(50),
	"borough" varchar(100),
	"neighborhood" varchar(100),
	"housing_type" varchar(100),
	"living_situation" varchar(150),
	"primary_caregiver" varchar(150),
	"hf_type" "hf_type" DEFAULT 'unknown',
	"nyha_class" "nyha_class" DEFAULT 'unknown',
	"lvef_percent" numeric(5, 2),
	"comorbidities" text,
	"education_level" varchar(150),
	"insurance" varchar(150),
	"income_level" varchar(100),
	"financial_strain" "financial_strain_level" DEFAULT 'unknown',
	"svi_level" varchar(50),
	"sdi_level" varchar(50),
	"food_security" varchar(100),
	"housing_stability" varchar(100),
	"transportation_access" varchar(100),
	"social_support" varchar(100),
	"health_literacy" varchar(100),
	"diuretic_medication" varchar(150),
	"diuretic_dose" varchar(100),
	"diuretic_frequency" varchar(100),
	"additional_diuretic" varchar(200),
	"mra_use" varchar(50),
	"number_hospitalizations_2yr" integer,
	"number_ed_visits_2yr" integer,
	"stage_of_change" varchar(100),
	"preferred_contact" varchar(100),
	"medication_adherence" "adherence_level" DEFAULT 'unknown',
	"main_adherence_barrier" varchar(255),
	"weight_monitoring_frequency" varchar(100),
	"weight_monitoring_barrier" varchar(255),
	"fluid_adherence" "adherence_level" DEFAULT 'unknown',
	"diet_adherence" "adherence_level" DEFAULT 'unknown',
	"diet_barrier" varchar(255),
	"symptom_burden" text,
	"ucla_loneliness_score" integer,
	"depression_severity" "depression_severity" DEFAULT 'unknown',
	"adl_status" varchar(255),
	"cognitive_status" varchar(255),
	"brief_narrative" text,
	"discharge_instructions" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "patients" ALTER COLUMN "status" SET DATA TYPE varchar(200);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ai_interactions" ADD COLUMN "transcript_id" uuid;
EXCEPTION
 WHEN duplicate_column THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "transcripts" ADD COLUMN "system_patient_prompt" text;
EXCEPTION
 WHEN duplicate_column THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "transcripts" ADD COLUMN "assistant_prompt" text;
EXCEPTION
 WHEN duplicate_column THEN null;
END $$;
DO $$ BEGIN
 ALTER TABLE "hf_patient_profiles" ADD CONSTRAINT "hf_patient_profiles_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hf_profiles_borough_idx" ON "hf_patient_profiles" USING btree ("borough");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hf_profiles_nyha_idx" ON "hf_patient_profiles" USING btree ("nyha_class");--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ai_interactions" ADD CONSTRAINT "ai_interactions_transcript_id_transcripts_id_fk" FOREIGN KEY ("transcript_id") REFERENCES "public"."transcripts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
