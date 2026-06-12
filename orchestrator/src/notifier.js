export async function notify(db, taskId, event) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task?.callback_url) return;

  const payload = {
    event,
    task_id: taskId,
    title: task.title,
    status: task.status,
    timestamp: new Date().toISOString(),
  };

  try {
    await fetch(task.callback_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.error(`[notifier] webhook failed for ${taskId}:`, err.message);
  }
}
