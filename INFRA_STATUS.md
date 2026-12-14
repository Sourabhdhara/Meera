The study board infrastructure for `study_board_replay` and `board_sync_step` is confirmed active between the renderer and server.

Ongoing work by Ben:
1. Define new message type `voice_sync_element` for real-time model-to-renderer pushes.
2. Update renderer `onmessage` to process and append these elements dynamically.
3. Integrate order sequence management.