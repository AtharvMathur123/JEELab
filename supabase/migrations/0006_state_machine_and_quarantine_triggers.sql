-- Phase 1, Task 1.6: DB-Enforced Question State Machine & Auto-Quarantine Triggers

CREATE OR REPLACE FUNCTION public.enforce_question_state_machine()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  has_diagram boolean;
  requires_distractor_check boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := now();
  ELSE
    NEW.updated_at := COALESCE(NEW.updated_at, now());
  END IF;

  -- New questions must enter the pipeline in 'draft'
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS NOT NULL AND NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'Illegal initial question status %: new questions must start in draft', NEW.status;
    END IF;
    RETURN NEW;
  END IF;

  -- Enforce allowed state-machine transitions when status changes (and explicitly permit repairing -> repairing)
  IF NEW.status IS NOT NULL AND (
    OLD.status IS DISTINCT FROM NEW.status
    OR (OLD.status = 'repairing' AND NEW.status = 'repairing')
  ) THEN
    IF NOT (
      (OLD.status = 'draft' AND NEW.status IN ('repairing', 'auto_validated', 'retired')) OR
      (OLD.status = 'repairing' AND NEW.status IN ('repairing', 'auto_validated', 'retired')) OR
      (OLD.status = 'auto_validated' AND NEW.status IN ('published', 'retired')) OR
      (OLD.status = 'published' AND NEW.status IN ('quarantined', 'retired')) OR
      (OLD.status = 'quarantined' AND NEW.status IN ('fixed', 'published', 'retired')) OR
      (OLD.status = 'fixed' AND NEW.status IN ('auto_validated', 'published', 'retired'))
    ) THEN
      RAISE EXCEPTION 'Illegal question status transition: % -> %', OLD.status, NEW.status;
    END IF;
  END IF;

  -- Enforce Section 5 Rule 8 gate proofs whenever target status is auto_validated or published
  IF NEW.status IN ('auto_validated', 'published') THEN
    has_diagram := (
      NULLIF(btrim(COALESCE(NEW.diagram_source, '')), '') IS NOT NULL
      OR NULLIF(btrim(COALESCE(NEW.diagram_url, '')), '') IS NOT NULL
    );
    requires_distractor_check := (
      NEW.verification_route = 'sympy'
      OR NEW.question_type IN ('single_choice', 'multi_correct', 'match_list')
    );

    IF NEW.verification_script IS NULL OR btrim(NEW.verification_script) = '' THEN
      RAISE EXCEPTION 'Cannot set question % to %: verification_script must be non-empty',
        NEW.id, NEW.status;
    END IF;

    IF NEW.verification_output IS NULL THEN
      RAISE EXCEPTION 'Cannot set question % to %: verification_output must not be NULL',
        NEW.id, NEW.status;
    END IF;

    IF requires_distractor_check AND NEW.distractors_verified IS NOT TRUE THEN
      RAISE EXCEPTION 'Cannot set question % to %: distractors_verified must be true for route % and type %',
        NEW.id, NEW.status, NEW.verification_route, NEW.question_type;
    END IF;

    IF NEW.solver_a_model IS NULL OR btrim(NEW.solver_a_model) = ''
       OR NEW.solver_b_model IS NULL OR btrim(NEW.solver_b_model) = ''
       OR NEW.solver_agreement_type IS NULL THEN
      RAISE EXCEPTION 'Cannot set question % to %: solver_a_model, solver_b_model, and solver_agreement_type are required',
        NEW.id, NEW.status;
    END IF;

    IF NEW.syllabus_verified IS NOT TRUE THEN
      RAISE EXCEPTION 'Cannot set question % to %: syllabus_verified must be true',
        NEW.id, NEW.status;
    END IF;

    IF NEW.quality_score IS NULL THEN
      RAISE EXCEPTION 'Cannot set question % to %: quality_score must not be NULL',
        NEW.id, NEW.status;
    END IF;

    IF NEW.pyq_similarity_score IS NULL OR NEW.pyq_similarity_score > 0.78 THEN
      RAISE EXCEPTION 'Cannot set question % to %: pyq_similarity_score (%) must be non-null and <= 0.78',
        NEW.id, NEW.status, NEW.pyq_similarity_score;
    END IF;

    IF has_diagram AND NEW.vlm_verified IS NOT TRUE THEN
      RAISE EXCEPTION 'Cannot set question % to %: vlm_verified must be true when diagram_source or diagram_url is present',
        NEW.id, NEW.status;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.validation_gate_logs vgl
      WHERE vgl.question_id = NEW.id
        AND vgl.gate_name = 'subject_verifier'
        AND vgl.passed IS TRUE
    ) THEN
      RAISE EXCEPTION 'Cannot set question % to %: missing passed subject_verifier row in validation_gate_logs',
        NEW.id, NEW.status;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.validation_gate_logs vgl
      WHERE vgl.question_id = NEW.id
        AND vgl.gate_name = 'dual_solver'
        AND vgl.passed IS TRUE
        AND COALESCE(array_length(vgl.solver_a_assumptions, 1), 0) > 0
        AND COALESCE(array_length(vgl.solver_b_assumptions, 1), 0) > 0
        AND EXISTS (
          SELECT 1 FROM unnest(vgl.solver_a_assumptions) AS a WHERE btrim(a) <> ''
        )
        AND EXISTS (
          SELECT 1 FROM unnest(vgl.solver_b_assumptions) AS b WHERE btrim(b) <> ''
        )
    ) THEN
      RAISE EXCEPTION 'Cannot set question % to %: missing passed dual_solver row with non-empty solver_a_assumptions and solver_b_assumptions in validation_gate_logs',
        NEW.id, NEW.status;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.validation_gate_logs vgl
      WHERE vgl.question_id = NEW.id
        AND vgl.gate_name = 'pyq_similarity'
        AND vgl.passed IS TRUE
    ) THEN
      RAISE EXCEPTION 'Cannot set question % to %: missing passed pyq_similarity row in validation_gate_logs',
        NEW.id, NEW.status;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.validation_gate_logs vgl
      WHERE vgl.question_id = NEW.id
        AND vgl.gate_name = 'syllabus_check'
        AND vgl.passed IS TRUE
    ) THEN
      RAISE EXCEPTION 'Cannot set question % to %: missing passed syllabus_check row in validation_gate_logs',
        NEW.id, NEW.status;
    END IF;

    IF has_diagram AND NOT EXISTS (
      SELECT 1
      FROM public.validation_gate_logs vgl
      WHERE vgl.question_id = NEW.id
        AND vgl.gate_name = 'vlm'
        AND vgl.passed IS TRUE
    ) THEN
      RAISE EXCEPTION 'Cannot set question % to %: missing passed vlm row in validation_gate_logs when diagram is present',
        NEW.id, NEW.status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_01_enforce_question_state_machine
  BEFORE INSERT OR UPDATE ON public.questions
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_question_state_machine();

CREATE OR REPLACE FUNCTION public.log_question_status_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  custom_reason text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.question_status_transitions (
      question_id,
      from_status,
      to_status,
      reason
    ) VALUES (
      NEW.id,
      NULL,
      NEW.status,
      'initial insert'
    );
  ELSIF OLD.status IS DISTINCT FROM NEW.status THEN
    custom_reason := NULLIF(current_setting('jeelab.transition_reason', true), '');
    INSERT INTO public.question_status_transitions (
      question_id,
      from_status,
      to_status,
      reason
    ) VALUES (
      NEW.id,
      OLD.status,
      NEW.status,
      COALESCE(custom_reason, format('status transition: %s -> %s', OLD.status, NEW.status))
    );
  END IF;

  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_02_log_question_status_transition
  AFTER INSERT OR UPDATE ON public.questions
  FOR EACH ROW
  EXECUTE FUNCTION public.log_question_status_transition();

CREATE OR REPLACE FUNCTION public.bump_question_flags_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := now();
  ELSE
    NEW.updated_at := COALESCE(NEW.updated_at, now());
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_01_bump_question_flags_updated_at
  BEFORE INSERT OR UPDATE ON public.question_flags
  FOR EACH ROW
  EXECUTE FUNCTION public.bump_question_flags_updated_at();

CREATE OR REPLACE FUNCTION public.auto_quarantine_flagged_question()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  active_flag_count integer;
BEGIN
  IF NEW.status IN ('open', 'investigating') THEN
    SELECT count(*)
    INTO active_flag_count
    FROM public.question_flags qf
    WHERE qf.question_id = NEW.question_id
      AND qf.status IN ('open', 'investigating');

    IF active_flag_count >= 2 THEN
      PERFORM set_config(
        'jeelab.transition_reason',
        format('auto-quarantined: %s active flags', active_flag_count),
        true
      );

      UPDATE public.questions
      SET status = 'quarantined'
      WHERE id = NEW.question_id
        AND status = 'published';

      PERFORM set_config('jeelab.transition_reason', '', true);
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_02_auto_quarantine_flagged_question
  AFTER INSERT OR UPDATE ON public.question_flags
  FOR EACH ROW
  EXECUTE FUNCTION public.auto_quarantine_flagged_question();
