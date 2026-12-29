package cn.aikanduanju.tv;

import android.graphics.*;
import android.graphics.drawable.Drawable;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;
import android.view.View;
import android.widget.ImageView;
import android.widget.TextView;
import java.util.*;
import java.util.concurrent.*;
import okhttp3.*;

// Only request same-station artwork for visible titles. A card and a backdrop may share a
// download, but a cached thumbnail must never become the source for a full-screen decode.
final class Posters {
    private static final int MAX=3*1024*1024;
    private final LinkedBlockingDeque<Runnable> queue=new LinkedBlockingDeque<>();
    private final ThreadPoolExecutor jobs=new ThreadPoolExecutor(2,2,0,TimeUnit.MILLISECONDS,queue);
    private final Handler main=new Handler(Looper.getMainLooper());
    private final Map<ImageView,Slot> pending=new IdentityHashMap<>();
    private final Map<ImageView,Slot> heroes=new IdentityHashMap<>();
    private Station owner;
    private final View.OnAttachStateChangeListener watch=new View.OnAttachStateChangeListener(){
        @Override public void onViewAttachedToWindow(View view){}
        @Override public void onViewDetachedFromWindow(View view){cancel((ImageView)view);}
    };
    private final Map<String,Fetch> active=new HashMap<>();
    private final LruCache<String,Picture> cache=new LruCache<String,Picture>(
        (int)Math.min(12L*1024*1024,Runtime.getRuntime().maxMemory()/10)) {
        @Override protected int sizeOf(String key,Picture picture){
            return picture.bitmap.getAllocationByteCount()+picture.wash.getAllocationByteCount();
        }
    };

    private static final class Picture {
        final Bitmap bitmap,wash;
        Picture(Bitmap bitmap) {
            this.bitmap=bitmap;
            // Build the surround once on the decode worker. Two resizes alone leave
            // visible blocks when a short portrait fills a whole TV row.
            int w=bitmap.getWidth(),h=bitmap.getHeight();
            float step=Math.min(1,160f/Math.max(w,h));
            Bitmap small=Bitmap.createScaledBitmap(bitmap,Math.max(1,Math.round(w*step)),Math.max(1,Math.round(h*step)),true);
            int sw=Math.max(1,small.getWidth()/3),sh=Math.max(1,small.getHeight()/3);
            int[] pixels=new int[sw*sh];
            Bitmap.createScaledBitmap(small,sw,sh,true).getPixels(pixels,0,sw,0,0,sw,sh);
            PosterFrame.soften(pixels,sw,sh);
            wash=Bitmap.createBitmap(pixels,sw,sh,Bitmap.Config.ARGB_8888);
        }
    }

    private static final class Cover extends Drawable {
        private final Picture picture;
        private final Paint paint=new Paint(Paint.ANTI_ALIAS_FLAG|Paint.FILTER_BITMAP_FLAG);
        private final RectF art=new RectF(),wash=new RectF();
        Cover(Picture picture){this.picture=picture;}
        @Override protected void onBoundsChange(Rect b){
            Bitmap image=picture.bitmap;
            float fit=PosterFrame.cardScale(b.width(),b.height(),image.getWidth(),image.getHeight());
            float w=image.getWidth()*fit,h=image.getHeight()*fit;
            art.set(b.exactCenterX()-w/2,b.exactCenterY()-h/2,b.exactCenterX()+w/2,b.exactCenterY()+h/2);
            float fill=Math.max((float)b.width()/picture.wash.getWidth(),(float)b.height()/picture.wash.getHeight());
            w=picture.wash.getWidth()*fill;h=picture.wash.getHeight()*fill;
            wash.set(b.exactCenterX()-w/2,b.exactCenterY()-h/2,b.exactCenterX()+w/2,b.exactCenterY()+h/2);
        }
        @Override public void draw(Canvas c){
            Rect b=getBounds();
            if(b.width()-art.width()>1||b.height()-art.height()>1){
                int saved=c.save(),alpha=paint.getAlpha();
                c.clipRect(b);paint.setAlpha(alpha/2);
                c.drawBitmap(picture.wash,null,wash,paint);
                paint.setAlpha(alpha);c.restoreToCount(saved);
            }
            c.drawBitmap(picture.bitmap,null,art,paint);
        }
        @Override public void setAlpha(int value){paint.setAlpha(value);invalidateSelf();}
        @Override public void setColorFilter(ColorFilter filter){paint.setColorFilter(filter);invalidateSelf();}
        @Override public int getOpacity(){return PixelFormat.TRANSLUCENT;}
    }

    private static final class Composition extends Drawable {
        private final Picture picture;
        private final boolean hero;
        private final Paint ink=new Paint(Paint.ANTI_ALIAS_FLAG|Paint.FILTER_BITMAP_FLAG);
        private final Paint soft=new Paint(Paint.FILTER_BITMAP_FLAG);
        private final RectF layer=new RectF(),surround=new RectF();
        private PosterFrame frame;
        Composition(Picture image,boolean hero){
            picture=image;this.hero=hero;soft.setAlpha(hero?164:192);
        }
        @Override protected void onBoundsChange(Rect box){
            int width=box.width(),height=box.height();
            if(width<=0||height<=0){frame=null;return;}
            Bitmap photo=picture.bitmap;
            PosterFrame f=frame=new PosterFrame(width,height,photo.getWidth(),photo.getHeight(),hero);
            layer.set(box.left+f.left,box.top+f.top,box.left+f.right,box.top+f.bottom);
            BitmapShader texture=new BitmapShader(photo,Shader.TileMode.CLAMP,Shader.TileMode.CLAMP);
            Matrix matrix=new Matrix();
            matrix.setScale(f.scale,f.scale);matrix.postTranslate(box.left+f.dx,box.top+f.dy);
            texture.setLocalMatrix(matrix);
            if(f.soften){
                float scale=Math.max((float)width/picture.wash.getWidth(),(float)height/picture.wash.getHeight());
                float w=picture.wash.getWidth()*scale,h=picture.wash.getHeight()*scale;
                // Keep the same vertical subject in the backdrop, even on extra-wide strips.
                float subjectY=(height*.5f-f.dy)/(photo.getHeight()*f.scale);
                float x=box.left+(width-w)*.5f;
                float y=box.top+Math.max(height-h,Math.min(0,height*.5f-h*subjectY));
                surround.set(x,y,x+w,y+h);
                // A faded seam for the expanded photo, or soft margins on both sides for tall artwork.
                boolean both=f.right<width-.5f;
                int[] colors={f.left>.5f?0:Color.WHITE,Color.WHITE,Color.WHITE,both?0:Color.WHITE};
                Shader mask=new LinearGradient(layer.left,0,layer.right,0,colors,
                    new float[]{0,hero?.23f:.16f,.84f,1},Shader.TileMode.CLAMP);
                ink.setShader(new ComposeShader(texture,mask,PorterDuff.Mode.DST_IN));
            }else ink.setShader(texture);
        }
        @Override public void draw(Canvas c){
            if(frame==null)return;
            if(frame.soften){
                c.save();c.clipRect(getBounds());
                c.drawColor(0xff0c0f16);
                c.drawBitmap(picture.wash,null,surround,soft);
                c.restore();
            }
            if(frame.top>.5f){
                float radius=layer.height()*.04f;
                c.drawRoundRect(layer,radius,radius,ink);
            }else c.drawRect(layer,ink);
        }
        @Override public void setAlpha(int value){ink.setAlpha(value);invalidateSelf();}
        @Override public void setColorFilter(ColorFilter filter){ink.setColorFilter(filter);invalidateSelf();}
        @Override public int getOpacity(){return PixelFormat.TRANSLUCENT;}
    }

    private static final class Slot {
        final ImageView image;
        final TextView fallback;
        final Station station;
        final boolean compose,hero;
        final int tier;
        String alternate;
        Fetch fetch;
        String requested;
        Runnable deferred;
        Slot(ImageView image,TextView fallback,Station station,boolean compose,boolean hero,String alternate){
            this.image=image;this.fallback=fallback;this.station=station;
            this.compose=compose;this.hero=hero;this.alternate=alternate;
            tier=PosterFrame.tier(image.getLayoutParams().width);
        }
        void display(Picture value){
            if(fallback!=null)fallback.setVisibility(value==null?View.VISIBLE:View.INVISIBLE);
            if(value==null){image.setImageDrawable(null);return;}
            // Each drawable computes its own aspect-preserving layout in view coordinates.
            image.setScaleType(ImageView.ScaleType.FIT_XY);
            image.setImageDrawable(compose?new Composition(value,hero):new Cover(value));
            if(hero&&!Ui.reducedMotion(image.getContext())){
                image.setAlpha(0f);
                image.animate().alpha(1f).setDuration(VisualSpec.FADE_MS).start();
            }
        }
    }

    void clearRequests(){
        for(ImageView image:new ArrayList<>(heroes.keySet()))cancel(image);
        for(ImageView image:pending.keySet())image.removeOnAttachStateChangeListener(watch);
        for(Fetch task:active.values())task.call.cancel();
        queue.clear();active.clear();pending.clear();
    }
    void release(){clearRequests();cache.evictAll();owner=null;}
    void stop(){release();jobs.shutdownNow();}
    void cancel(ImageView view){
        Slot art=heroes.remove(view);
        if(art!=null){
            if(art.deferred!=null)main.removeCallbacks(art.deferred);
            view.animate().cancel();view.setAlpha(1f);
        }
        view.removeOnAttachStateChangeListener(watch);
        Slot old=pending.remove(view);
        if(old==null)return;
        Fetch task=old.fetch;
        task.slots.remove(old);
        if(task.slots.isEmpty()){
            queue.remove(task);task.call.cancel();active.remove(task.path);
        }
    }
    void bind(ImageView view,Station station,String path){bind(view,station,path,null);}
    void bind(ImageView view,Station station,String path,TextView fallback){
        bind(view,station,path,fallback,"");
    }
    void bind(ImageView view,Station station,String path,TextView fallback,String alternate){
        start(new Slot(view,fallback,station,false,false,alternate),path);
    }
    void art(ImageView view,Station station,Library.Season s,boolean hero){art(view,station,s,hero,null);}
    void art(ImageView view,Station station,Library.Season s,boolean hero,TextView fallback){
        boolean wide=!s.wide.isEmpty()&&!s.wide.equals(s.poster);
        start(new Slot(view,fallback,station,true,hero,wide?s.artwork():""),wide?s.wide:s.artwork());
    }
    private void start(Slot slot,String path){
        if(owner!=slot.station){
            release();
            owner=slot.station;
        }
        Slot previous=heroes.get(slot.image);
        if(slot.hero&&previous!=null&&Objects.equals(path,previous.requested)
            &&slot.fallback==previous.fallback&&Objects.equals(slot.alternate,previous.alternate))return;
        cancel(slot.image);
        slot.display(null);
        if(jobs.isShutdown())return;
        if(slot.hero){
            slot.requested=path;
            heroes.put(slot.image,slot);
            slot.image.addOnAttachStateChangeListener(watch);
            // First paint follows the channel switch immediately. Only subsequent
            // focus changes wait; this never delays preview or platform activation.
            if(previous!=null){
                slot.deferred=()->{
                    if(heroes.get(slot.image)!=slot||!slot.image.isAttachedToWindow())return;
                    slot.deferred=null;
                    load(slot,path);
                };
                main.postDelayed(slot.deferred,VisualSpec.SETTLE_MS);
                return;
            }
        }
        load(slot,path);
    }
    private void load(Slot slot,String path){
        if(path==null||!Directory.imagePath(path)){fallback(slot);return;}
        Picture cached=cache.get(slot.tier+":"+path);
        if(cached!=null){slot.display(cached);return;}
        Fetch task=active.get(path);
        if(task==null){
            try{task=new Fetch(slot.station,path);}
            catch(IllegalArgumentException invalid){fallback(slot);return;}
            active.put(path,task);
        }
        slot.fetch=task;task.slots.add(slot);pending.put(slot.image,slot);
        if(!slot.hero)slot.image.addOnAttachStateChangeListener(watch);
        task.tier=Math.max(task.tier,slot.tier);
        if(task.slots.size()==1)jobs.execute(task);
        if(slot.hero&&queue.remove(task))queue.offerFirst(task);
    }
    private void fallback(Slot slot){
        if(slot.alternate.isEmpty())return;
        String path=slot.alternate;slot.alternate="";load(slot,path);
    }

    private final class Fetch implements Runnable {
        final String path;
        final Call call;
        final List<Slot> slots=new ArrayList<>();
        volatile int tier;
        Fetch(Station station,String path){
            this.path=path;
            Request request=new Request.Builder().url(station.address()+path).build();
            call=station.http.newCall(request);
        }
        @Override public void run(){
            Picture picture=null;
            int target=tier;
            boolean denied=false;
            try(Response result=call.execute()){
                ResponseBody body=result.body();
                denied=result.code()==401||result.code()==403;
                if(!call.isCanceled()&&result.isSuccessful()&&body!=null&&body.contentLength()<=MAX&&!body.source().request(MAX+1)){
                    byte[] bytes=body.bytes();
                    BitmapFactory.Options info=new BitmapFactory.Options();
                    info.inJustDecodeBounds=true;
                    BitmapFactory.decodeByteArray(bytes,0,bytes.length,info);
                    if(info.outWidth>0&&info.outHeight>0&&!call.isCanceled()){
                        target=tier;
                        info.inSampleSize=PosterFrame.sample(info.outWidth,info.outHeight,target);
                        info.inJustDecodeBounds=false;
                        info.inPreferredConfig=Bitmap.Config.RGB_565;
                        Bitmap image=BitmapFactory.decodeByteArray(bytes,0,bytes.length,info);
                        if(image!=null&&!call.isCanceled())picture=new Picture(image);
                    }
                }
            }catch(Exception unavailable){ /* Keep the label or try the authorized cover for this season. */ }
            final Picture ready=picture;
            final int decodedTier=target;
            final boolean forbidden=denied;
            if(!call.isCanceled())main.post(()->finish(ready,decodedTier,forbidden));
        }
        private void finish(Picture picture,int decodedTier,boolean forbidden){
            if(active.get(path)!=this)return;
            active.remove(path);
            if(picture!=null)cache.put(decodedTier+":"+path,picture);
            for(Slot slot:slots){
                if(pending.get(slot.image)!=slot)continue;
                pending.remove(slot.image);
                if(!slot.hero)slot.image.removeOnAttachStateChangeListener(watch);
                if(picture==null){if(!forbidden)fallback(slot);}
                else if(slot.tier>decodedTier)load(slot,path);
                else slot.display(picture);
            }
        }
    }
}
