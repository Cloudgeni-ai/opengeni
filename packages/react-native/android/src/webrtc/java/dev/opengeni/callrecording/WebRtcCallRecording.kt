package dev.opengeni.callrecording

import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.os.SystemClock
import android.util.Log
import com.facebook.react.bridge.ReactContext
import com.oney.WebRTCModule.WebRTCModule
import com.oney.WebRTCModule.WebRTCModuleOptions
import dev.opengeni.call.CallRecording
import dev.opengeni.call.CallRecordingAudio
import dev.opengeni.call.CallRecordingFrames
import dev.opengeni.call.callFrameSignature
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import org.webrtc.VideoFrame
import org.webrtc.VideoSink
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule

/**
 * The WebRTC side of the call recording, built only when the app has
 * react-native-webrtc. At launch it gives WebRTC the audio device module it
 * would build itself (same builder and settings) plus a samples callback, so
 * the recording hears exactly what the call sends; an app that set its own
 * module keeps it, and then only frames are recorded.
 */
object WebRtcCallRecording {
  private const val TAG = "OpenGeniCall"

  @JvmStatic
  fun install(context: Context) {
    val options = WebRTCModuleOptions.getInstance()
    if (options.audioDeviceModule == null) {
      options.audioDeviceModule =
        JavaAudioDeviceModule.builder(context.applicationContext)
          .setEnableVolumeLogger(false)
          .setSamplesReadyCallback { samples ->
            CallRecordingAudio.onSamples(samples.data, samples.sampleRate, samples.channelCount)
          }
          .createAudioDeviceModule()
      CallRecording.audioInstalled = true
    } else {
      Log.i(TAG, "The app set its own WebRTC audio device: calls record frames only")
    }
    CallRecording.frames = WebRtcFrames
  }
}

internal object WebRtcFrames : CallRecordingFrames {
  private var track: VideoTrack? = null
  private var sink: FrameSink? = null

  @Synchronized
  override fun start(
    reactContext: Any,
    trackId: String,
    intervalMs: Int,
    maxLongSide: Int,
    maxShortSide: Int,
    emit: (ByteArray, ByteArray?) -> Unit,
  ): Boolean {
    val context = reactContext as? ReactContext ?: return false
    val module = context.getNativeModule(WebRTCModule::class.java) ?: return false
    // The track was created before JavaScript learned its id, so reading it
    // here does not race WebRTCModule's own executor.
    val video =
      try {
        module.getTrack(-1, trackId) as? VideoTrack
      } catch (_: Exception) {
        null
      } ?: return false
    stop()
    val next = FrameSink(intervalMs.coerceAtLeast(250).toLong(), maxLongSide, maxShortSide, emit)
    video.addSink(next)
    track = video
    sink = next
    return true
  }

  @Synchronized
  override fun stop() {
    val current = sink ?: return
    current.stopped.set(true)
    try {
      track?.removeSink(current)
    } catch (_: Exception) {
      // The track is already disposed.
    }
    track = null
    sink = null
  }
}

/**
 * Keeps one frame per interval as an upright JPEG that fits within
 * `maxLongSide` x `maxShortSide`: scaled by WebRTC (which also reads texture
 * frames), rotated while copying into NV21, encoded off WebRTC's thread.
 */
private class FrameSink(
  private val intervalMs: Long,
  private val maxLongSide: Int,
  private val maxShortSide: Int,
  private val emit: (ByteArray, ByteArray?) -> Unit,
) : VideoSink {
  val stopped = AtomicBoolean(false)
  private val busy = AtomicBoolean(false)
  private var lastAt = 0L

  override fun onFrame(frame: VideoFrame) {
    val now = SystemClock.elapsedRealtime()
    if (stopped.get() || now - lastAt < intervalMs || !busy.compareAndSet(false, true)) return
    lastAt = now
    frame.retain()
    encoder.execute {
      try {
        val encoded = jpeg(frame)
        if (encoded != null && !stopped.get()) emit(encoded.first, encoded.second)
      } catch (error: Exception) {
        Log.w("OpenGeniCall", "Call recording frame", error)
      } finally {
        frame.release()
        busy.set(false)
      }
    }
  }

  private fun even(value: Double) = max(2, (value / 2).roundToInt() * 2)

  /** The upright JPEG, with the signature of its brightness (see callFrameSignature). */
  private fun jpeg(frame: VideoFrame): Pair<ByteArray, ByteArray?>? {
    val buffer = frame.buffer
    val rotation = ((frame.rotation % 360) + 360) % 360
    val upright = rotation % 180 == 0
    val shownLong = max(buffer.width, buffer.height)
    val shownShort = min(buffer.width, buffer.height)
    val scale = minOf(1.0, maxLongSide.toDouble() / shownLong, maxShortSide.toDouble() / shownShort)
    val width = even(buffer.width * scale)
    val height = even(buffer.height * scale)
    val scaled = buffer.cropAndScale(0, 0, buffer.width, buffer.height, width, height)
    val i420 =
      try {
        scaled.toI420()
      } finally {
        scaled.release()
      } ?: return null
    try {
      val outWidth = if (upright) width else height
      val outHeight = if (upright) height else width
      val nv21 = ByteArray(outWidth * outHeight * 3 / 2)
      val y = ByteArray(i420.dataY.remaining()).also { i420.dataY.duplicate().get(it) }
      val u = ByteArray(i420.dataU.remaining()).also { i420.dataU.duplicate().get(it) }
      val v = ByteArray(i420.dataV.remaining()).also { i420.dataV.duplicate().get(it) }
      for (row in 0 until outHeight) {
        for (column in 0 until outWidth) {
          val sx = sourceX(column, row, width, rotation)
          val sy = sourceY(column, row, height, rotation)
          nv21[row * outWidth + column] = y[sy * i420.strideY + sx]
        }
      }
      val chroma = outWidth * outHeight
      for (row in 0 until outHeight / 2) {
        for (column in 0 until outWidth / 2) {
          val sx = sourceX(column, row, width / 2, rotation)
          val sy = sourceY(column, row, height / 2, rotation)
          val at = chroma + row * outWidth + column * 2
          nv21[at] = v[sy * i420.strideV + sx]
          nv21[at + 1] = u[sy * i420.strideU + sx]
        }
      }
      val out = ByteArrayOutputStream()
      YuvImage(nv21, ImageFormat.NV21, outWidth, outHeight, null)
        .compressToJpeg(Rect(0, 0, outWidth, outHeight), 70, out)
      // NV21 starts with the upright frame's luma plane, one byte a pixel.
      return out.toByteArray() to callFrameSignature(nv21, outWidth, outHeight, outWidth)
    } finally {
      i420.release()
    }
  }

  // Where pixel (x, y) of the upright image comes from in a frame of the
  // given width or height, for the frame's clockwise display rotation.
  private fun sourceX(x: Int, y: Int, width: Int, rotation: Int): Int =
    when (rotation) {
      90 -> y
      180 -> width - 1 - x
      270 -> width - 1 - y
      else -> x
    }

  private fun sourceY(x: Int, y: Int, height: Int, rotation: Int): Int =
    when (rotation) {
      90 -> height - 1 - x
      180 -> height - 1 - y
      270 -> x
      else -> y
    }

  companion object {
    private val encoder = Executors.newSingleThreadExecutor()
  }
}
