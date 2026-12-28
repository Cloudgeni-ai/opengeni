package dev.opengeni.foreground

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.lang.ref.WeakReference

/**
 * Keeps JavaScript timers running while a call or a recording goes on in the
 * background.
 *
 * React Native on Android stops setTimeout and setInterval when the app leaves
 * the screen, even with a foreground service: a call then sends no heartbeat,
 * and the server ends it. Timers go on while a headless JavaScript task runs,
 * so one runs for as long as any [ForegroundService] is wanted. JavaScript
 * registers the task (src/background-timers.ts); without it nothing changes.
 */
internal object BackgroundTimers {
  private const val TAG = "OpenGeniTimers"
  /** The same name as in src/background-timers.ts. */
  private const val TASK = "OpenGeniBackgroundTimers"

  // Everything below is used on the main thread only.
  private val main = Handler(Looper.getMainLooper())
  private val holders = HashSet<String>()
  private var react = WeakReference<ReactContext>(null)
  private var task: Pair<HeadlessJsTaskContext, Int>? = null

  /** The React instance whose timers to keep. A module calls this when it is created. */
  fun attach(context: Context?) {
    val next = context as? ReactContext ?: return
    main.post {
      if (react.get() === next) return@post
      finish()
      react = WeakReference(next)
    }
  }

  /** Keep timers running until [release] with the same [holder]. Safe to repeat. */
  fun hold(holder: String) {
    main.post {
      holders.add(holder)
      begin()
    }
  }

  fun release(holder: String) {
    main.post {
      holders.remove(holder)
      if (holders.isEmpty()) finish()
    }
  }

  private fun begin() {
    if (task?.let { (tasks, id) -> tasks.isTaskRunning(id) } == true) return
    val context = react.get()?.takeIf { it.hasActiveReactInstance() } ?: return
    try {
      val tasks = HeadlessJsTaskContext.getInstance(context)
      // No timeout, and allowed while the app is on screen: it starts there.
      task = tasks to tasks.startTask(HeadlessJsTaskConfig(TASK, Arguments.createMap(), 0, true))
    } catch (error: Exception) {
      Log.w(TAG, "Timers stop while the app is in the background", error)
    }
  }

  private fun finish() {
    val (tasks, id) = task ?: return
    task = null
    try {
      if (tasks.isTaskRunning(id)) tasks.finishTask(id)
    } catch (error: Exception) {
      Log.w(TAG, "Could not finish the background timers task", error)
    }
  }
}
