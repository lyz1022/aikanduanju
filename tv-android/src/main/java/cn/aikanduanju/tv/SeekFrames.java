package cn.aikanduanju.tv;

import android.graphics.Bitmap;
import android.graphics.SurfaceTexture;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.view.PixelCopy;
import android.view.Surface;
import android.view.TextureView;
import androidx.annotation.OptIn;
import androidx.media3.common.*;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import androidx.media3.exoplayer.*;
import androidx.media3.exoplayer.mediacodec.*;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import androidx.media3.exoplayer.video.MediaCodecVideoRenderer;
import java.io.IOException;
import java.util.ArrayList;
import java.util.concurrent.TimeUnit;
import okhttp3.Dispatcher;
import okhttp3.OkHttpClient;
import okhttp3.Response;

/** One held direction key, one immutable media item. Only the main thread owns the view. */
@OptIn(markerClass=UnstableApi.class)
final class SeekFrames implements TextureView.SurfaceTextureListener {
    private final MainActivity a;
    private final Station station;
    private final TvPlayer owner;
    private final Directory member;
    private final TextureView texture;
    private final MediaItem item;
    private final Runnable onReady,onUnavailable;
    private final Station.Rejection reject;
    private final Dispatcher reads=new Dispatcher();
    private final Runnable draw=this::draw,expire=()->unavailable("timeout");
    private volatile boolean closed;
    private boolean ready,waiting,scheduled;
    private long wanted=-1,sent=-1,nextAt;
    private Handler worker;
    // Created and released entirely on the helper looper. Never block the main player on codec shutdown.
    private ExoPlayer decoder;
    private Surface surface;

    SeekFrames(MainActivity a,Station station,MediaItem item,TextureView texture,
               Runnable onReady,Runnable onUnavailable,Station.Rejection reject){
        this.a=a;this.station=station;this.item=item;this.texture=texture;
        this.onReady=onReady;this.onUnavailable=onUnavailable;this.reject=reject;
        owner=a.player;member=a.directory;
    }

    private boolean current(){
        return !closed&&!a.stopped&&a.player==owner&&a.station==station&&a.directory==member;
    }
    // Only the player's own video buffer, never the activity window. Keep one
    // small frame in this gesture; a short key press makes no media request.
    interface Origin {void ready(Bitmap image);}
    void prepare(Surface video,int width,int height,Origin origin){
        if(!current()||item==null||item.localConfiguration==null
                ||!station.accepts(item.localConfiguration.uri.toString())
                ||item.localConfiguration.drmConfiguration!=null
                ||Build.VERSION.SDK_INT<24||!video.isValid())return;
        a.io.execute(()->{
            if(closed||!video.isValid())return;
            Bitmap image=Bitmap.createBitmap(width,height,Bitmap.Config.ARGB_8888);
            try{
                PixelCopy.request(video,image,status->{
                    if(status==PixelCopy.SUCCESS&&current()&&!ready&&a.hasWindowFocus()
                            &&video.isValid()&&owner.ownsPreview(video,item))origin.ready(image);
                    else image.recycle();
                },a.main);
            }catch(IllegalArgumentException|IllegalStateException invalidSurface){image.recycle();}
        });
    }
    void request(long targetMs){
        if(!current()){close();return;}
        if(targetMs<0)return;
        if(wanted<0){
            if(item==null||item.localConfiguration==null||
                    !station.accepts(item.localConfiguration.uri.toString())){
                unavailable("source");return;
            }
            a.main.postDelayed(expire,2500);
            texture.setSurfaceTextureListener(this);
            SurfaceTexture available=texture.getSurfaceTexture();
            if(available!=null)attach(available);
        }
        wanted=targetMs;
        schedule();
    }
    private void attach(SurfaceTexture available){
        if(!current()||worker!=null)return;
        surface=new Surface(available);
        HandlerThread thread=new HandlerThread("TV seek frames",Process.THREAD_PRIORITY_BACKGROUND);
        thread.start();
        worker=new Handler(thread.getLooper());
    }
    @Override public void onSurfaceTextureAvailable(SurfaceTexture s,int w,int h){attach(s);schedule();}
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture s,int w,int h){}
    @Override public void onSurfaceTextureUpdated(SurfaceTexture s){
        // A decoder callback can precede the texture's first visible buffer.
        if(!ready&&current()&&sent>=0){
            ready=true;
            if(BuildConfig.DEBUG)Log.i("AikanSeek","first texture");
            onReady.run();
        }
    }
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture s){
        unavailable("surface");
        return true;
    }

    // No queue of obsolete seeks. Wait for the previous frame, then sample the newest pointer.
    private void schedule(){
        if(closed||worker==null||waiting||scheduled||wanted==sent)return;
        scheduled=true;
        a.main.postAtTime(draw,nextAt);
    }
    private void draw(){
        if(!current()){close();return;}
        scheduled=false;
        waiting=true;
        long position=sent=wanted;
        nextAt=SystemClock.uptimeMillis()+150;
        a.main.removeCallbacks(expire);
        a.main.postDelayed(expire,2500);
        worker.post(()->seek(position));
    }
    private void rendered(){
        if(!current()||!waiting)return;
        waiting=false;
        a.main.removeCallbacks(expire);
        if(BuildConfig.DEBUG)Log.i("AikanSeek","frame ms="+sent);
        schedule();
    }
    private void denied(String reason){
        if(!current())return;
        close();
        reject.reject(reason);
    }
    private void unavailable(String cause){
        if(!current()){close();return;}
        if(BuildConfig.DEBUG)Log.i("AikanSeek","unavailable "+cause);
        close();
        onUnavailable.run();
    }

    // Local HLS chunks are siblings of this exact episode's manifest. For online HLS
    // the station gives each child its own short-lived TV ticket.
    static boolean allowed(String source,boolean playlist,String path){
        if(source.startsWith("/api/tv/asset/")){
            return (source.equals(path)||playlist)&&Directory.mediaPath(path,false);
        }
        if(Library.isFile(source))return source.equals(path);
        int pos=source.lastIndexOf("/hls/");
        if(!playlist||pos<1||!Library.isFile(source.substring(0,pos))
                ||!source.endsWith("/index.m3u8"))return false;
        String base=source.substring(0,source.lastIndexOf('/')+1);
        return source.equals(path)||path.startsWith(base)&&path.substring(base.length()).matches("[0-9]{1,8}\\.ts");
    }
    private OkHttpClient media(){
        String source=item.localConfiguration.uri.getEncodedPath();
        boolean playlist=MimeTypes.APPLICATION_M3U8.equals(item.localConfiguration.mimeType)
            ||source.endsWith(".m3u8");
        // A previous seek may leave an idle HTTP connection that the server has
        // already closed. Keep OkHttp's stale connection recovery for these GETs.
        OkHttpClient.Builder client=station.playback(reason->a.main.post(()->denied(reason)))
            .newBuilder().dispatcher(reads).cache(null)
            .connectTimeout(2200,TimeUnit.MILLISECONDS).readTimeout(2200,TimeUnit.MILLISECONDS);
        // Wrap the station interceptor so its specific viewing-limit response is delivered first.
        client.interceptors().add(0,chain->{
            String path=chain.request().url().encodedPath();
            if(closed||!"GET".equals(chain.request().method())||!allowed(source,playlist,path))
                throw new IOException("当前画面不可用");
            Response response=chain.proceed(chain.request());
            if(response.code()==401||response.code()==403)a.main.post(()->denied(null));
            return response;
        });
        return client.build();
    }

    private RenderersFactory videoOnly(){
        // Avoid claiming the only hardware decoder. Give the active movie priority on shared devices.
        MediaCodecSelector selector=(mime,secure,tunnel)->{
            ArrayList<MediaCodecInfo> available=new ArrayList<>();
            for(MediaCodecInfo info:MediaCodecSelector.DEFAULT.getDecoderInfos(mime,secure,tunnel)){
                if(info.softwareOnly||info.getMaxSupportedInstances()>1)available.add(info);
            }
            return available;
        };
        DefaultMediaCodecAdapterFactory adapters=new DefaultMediaCodecAdapterFactory(a);
        return (handler,video,audio,text,metadata)->new Renderer[]{
            new MediaCodecVideoRenderer.Builder(a).setEventHandler(handler).setEventListener(video)
                .setMediaCodecSelector(selector).setEnableDecoderFallback(true)
                .setCodecAdapterFactory(config->{
                    config.mediaFormat.setInteger(MediaFormat.KEY_PRIORITY,C.MEDIA_CODEC_PRIORITY_NON_REALTIME);
                    return adapters.createAdapter(config);
                }).build()
        };
    }

    private void seek(long position){
        if(closed)return;
        try{
            if(decoder!=null){decoder.seekTo(position);return;}
            DefaultLoadControl buffer=new DefaultLoadControl.Builder().setBufferDurationsMs(200,800,0,0)
                .setTargetBufferBytes(2*1024*1024).setPrioritizeTimeOverSizeThresholds(false).build();
            decoder=new ExoPlayer.Builder(a,videoOnly()).setLooper(worker.getLooper())
                .setAudioAttributes(AudioAttributes.DEFAULT,false).setPriority(C.PRIORITY_PLAYBACK_PRELOAD)
                .setSeekParameters(SeekParameters.EXACT).setLoadControl(buffer)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(new OkHttpDataSource.Factory(media()))
                    .setLoadErrorHandlingPolicy(new DefaultLoadErrorHandlingPolicy(0))).build();
            if(closed)return;
            decoder.setPlayWhenReady(false);
            decoder.setTrackSelectionParameters(decoder.getTrackSelectionParameters().buildUpon()
                .setForceLowestBitrate(true).setTrackTypeDisabled(C.TRACK_TYPE_AUDIO,true)
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT,true).build());
            decoder.addListener(new Player.Listener(){
                @Override public void onRenderedFirstFrame(){a.main.post(SeekFrames.this::rendered);}
                @Override public void onPlayerError(PlaybackException error){
                    a.main.post(()->unavailable("media "+error.errorCode));
                }
            });
            decoder.setVideoSurface(surface);
            decoder.setMediaItem(item,position);
            decoder.prepare();
        }catch(RuntimeException error){a.main.post(()->unavailable(error.getClass().getSimpleName()));}
    }

    void close(){
        if(closed)return;
        closed=true;
        a.main.removeCallbacks(draw);a.main.removeCallbacks(expire);
        if(texture.getSurfaceTextureListener()==this)texture.setSurfaceTextureListener(null);
        if(worker!=null)worker.postAtFrontOfQueue(()->{
            reads.cancelAll();
            try{if(decoder!=null)decoder.release();}
            finally{surface.release();worker.getLooper().quitSafely();}
        });
        if(BuildConfig.DEBUG)Log.i("AikanSeek","closed");
    }
}
