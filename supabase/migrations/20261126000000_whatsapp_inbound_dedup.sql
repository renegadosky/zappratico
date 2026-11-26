-- Evita processar/responder duas vezes o mesmo evento reenviado pela Meta.
-- Remove duplicatas antigas de mensagens recebidas e cria índice único parcial.
DO $$
BEGIN
  DELETE FROM public.messages a
  USING public.messages b
  WHERE a.direction = 'inbound'
    AND b.direction = 'inbound'
    AND a.wa_message_id IS NOT NULL
    AND a.wa_message_id = b.wa_message_id
    AND a.ctid > b.ctid;

  CREATE UNIQUE INDEX IF NOT EXISTS messages_inbound_wa_message_id_uniq
    ON public.messages (wa_message_id)
    WHERE wa_message_id IS NOT NULL AND direction = 'inbound';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'dedup index not created: %', SQLERRM;
END $$;
