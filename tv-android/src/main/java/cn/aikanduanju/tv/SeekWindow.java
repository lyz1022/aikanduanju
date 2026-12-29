package cn.aikanduanju.tv;

import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.media3.common.MediaItem;

/** Non-focusable preview above the held position. The time remains visible when
 * this optional frame is unavailable, and the main video stays at the origin. */
final class SeekWindow {
    static final int EDGE=54, BOTTOM=464, TIME=23, BORDER=2;
    static final class Bounds {
        final int width,height,videoWidth,videoHeight;
        Bounds(float ratio){
            if(!(ratio>0)||Float.isInfinite(ratio))ratio=16f/9;
            int max=ratio>=1?116:152;
            videoHeight=Math.max(1,Math.min(max,Math.round(204/ratio)));
            videoWidth=Math.max(1,Math.min(204,Math.round(videoHeight*ratio)));
            width=Math.max(90,videoWidth)+BORDER*2;
            height=videoHeight+TIME+BORDER*2;
        }
        float left(long ms,long duration){
            float x=EDGE+(960-2*EDGE)*(float)ms/duration;
            return Math.max(EDGE,Math.min(960-EDGE-width,x-width*.5f));
        }
    }

    private final FrameLayout parent,card;
    private final Ui ui;
    private final PlayerFeedback feedback;
    private final TextView label;
    private final Bounds bounds;
    private final SeekFrames frames;
    private final ImageView origin;
    private long shown=-1;
    private boolean removed;

    SeekWindow(MainActivity activity,Station station,MediaItem item,PlayerFeedback feedback,float ratio,
               Station.Rejection reject){
        this.feedback=feedback;
        parent=(FrameLayout)feedback.getParent();
        ui=activity.ui;
        bounds=new Bounds(ratio);
        card=ui.put(parent,new FrameLayout(activity),0,BOTTOM-bounds.height,bounds.width,bounds.height);
        card.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        card.setVisibility(View.INVISIBLE);
        card.setBackground(ui.box(0xff14161d,Ui.INK,8));
        card.setClipToOutline(true);
        card.setElevation(ui.u(6));
        TextureView texture=ui.put(card,new TextureView(activity),(bounds.width-bounds.videoWidth)/2,
            BORDER,bounds.videoWidth,bounds.videoHeight);
        origin=ui.put(card,new ImageView(activity),(bounds.width-bounds.videoWidth)/2,
            BORDER,bounds.videoWidth,bounds.videoHeight);
        origin.setScaleType(ImageView.ScaleType.FIT_XY);
        label=ui.label(card,"",BORDER,bounds.videoHeight+BORDER,bounds.width-BORDER*2,TIME,14,Ui.INK,true);
        label.setGravity(Gravity.CENTER);
        frames=new SeekFrames(activity,station,item,texture,()->{
            origin.setImageDrawable(null);
            showFrame();
        },this::close,reason->{
            close();
            reject.reject(reason);
        });
    }
    void prepare(Surface video){
        // Match the display up to 1080p. A 4K TV still needs only a thumbnail.
        float scale=Math.min(2f,Math.max(1f,ui.scale));
        frames.prepare(video,Math.round(bounds.videoWidth*scale),Math.round(bounds.videoHeight*scale),image->{
            origin.setImageBitmap(image);
            if(shown>=0)showFrame();
        });
    }
    private void showFrame(){
        if(removed||shown<0)return;
        card.setAlpha(1f);
        feedback.frameVisible(true);
    }

    void move(long target,long duration){
        if(removed)return;
        card.setTranslationX(ui.u(bounds.left(target,duration)));
        boolean first=shown<0;
        if(shown!=target/100){
            shown=target/100;
            label.setText(PlayerFeedback.seekStamp(target));
        }
        if(first){
            card.setAlpha(.01f);
            card.setVisibility(View.VISIBLE);
            if(origin.getDrawable()!=null)showFrame();
            if(BuildConfig.DEBUG)android.util.Log.i("AikanSeek","hold origin="+(origin.getDrawable()!=null));
        }
        frames.request(target);
    }
    void close(){
        if(removed)return;
        removed=true;
        feedback.frameVisible(false);
        card.setAlpha(0);
        frames.close();
        origin.setImageDrawable(null);
        parent.removeView(card);
    }
}
