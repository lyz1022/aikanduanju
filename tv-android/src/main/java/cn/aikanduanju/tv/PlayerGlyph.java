package cn.aikanduanju.tv;

import android.graphics.*;
import android.graphics.drawable.Drawable;

// Vector transport icons drawn at the TV's actual scale.
final class PlayerGlyph extends Drawable {
    private final int code;
    private final Paint p=new Paint(Paint.ANTI_ALIAS_FLAG);
    PlayerGlyph(int code){this.code=code;p.setColor(Color.WHITE);}
    @Override public void setTint(int color){p.setColor(color);invalidateSelf();}
    @Override public void draw(Canvas c){
        int save=c.save();
        Rect r=getBounds();
        c.translate(r.left,r.top);c.scale(r.width()/24f,r.height()/24f);
        p.setStyle(Paint.Style.FILL);
        if(code==1){c.drawRect(5,4,10,20,p);c.drawRect(14,4,19,20,p);}
        else if(code==4){
            for(int y=5;y<=19;y+=7){c.drawCircle(3,y,1.5f,p);c.drawRect(8,y-1,22,y+1,p);}
        }else if(code==5){
            p.setStyle(Paint.Style.STROKE);p.setStrokeWidth(2.4f);
            c.drawCircle(12,12,7.7f,p);c.drawCircle(12,12,2.6f,p);
            for(int i=0;i<8;i++){c.drawLine(12,1,12,5,p);c.rotate(45,12,12);}
        }else if(code>=6){
            p.setStyle(Paint.Style.STROKE);p.setStrokeWidth(2f);
            if(code==6){
                c.drawArc(2,4,22,24,145,250,false,p);c.drawLine(12,14,18,8,p);c.drawCircle(12,14,1,p);
            }else if(code==7){
                c.drawRoundRect(2,4,22,17,2,2,p);c.drawLine(8,21,16,21,p);
                c.drawLine(10,8,15,11,p);c.drawLine(15,11,10,14,p);
            }else if(code==8){
                c.drawLine(3,9,3,3,p);c.drawLine(3,3,9,3,p);c.drawLine(3,3,9,9,p);
                c.drawLine(21,15,21,21,p);c.drawLine(21,21,15,21,p);c.drawLine(21,21,15,15,p);
            }else if(code==10){
                c.drawCircle(12,12,9,p);
                c.drawLine(12,6,12,12,p);c.drawLine(12,12,17,15,p);
            }else if(code==11){
                c.drawCircle(12,12,9,p);
                c.drawLine(12,7,12,9,p);c.drawLine(12,11,12,17,p);
            }else{
                for(int i=0;i<2;i++){
                    c.drawLine(3,13,3,6,p);c.drawLine(3,6,19,6,p);
                    c.drawLine(19,6,15,2,p);c.drawLine(19,6,15,10,p);c.rotate(180,12,12);
                }
            }
        }else{
            if(code==0)c.scale(-1,1,12,12);
            Path path=new Path();path.moveTo(4,3);path.lineTo(code==2?21:17,12);path.lineTo(4,21);path.close();
            c.drawPath(path,p);if(code!=2)c.drawRect(18,3,21,21,p);
        }
        c.restoreToCount(save);
    }
    @Override public void setAlpha(int value){p.setAlpha(value);}
    @Override public void setColorFilter(ColorFilter f){p.setColorFilter(f);}
    @SuppressWarnings("deprecation") @Override public int getOpacity(){return PixelFormat.TRANSLUCENT;}
}
