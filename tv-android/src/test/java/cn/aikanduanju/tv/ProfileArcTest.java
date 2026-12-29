package cn.aikanduanju.tv;

import java.util.HashSet;
import java.util.Set;
import org.junit.Test;
import static org.junit.Assert.*;
import static cn.aikanduanju.tv.ProfileArc.*;

public final class ProfileArcTest {
    @Test public void exactlyOneCenterAndNoDuplicateAccounts(){
        for(int n:new int[]{1,2,3,4,5,6,7,8,9,10,100,2000}){
            for(int selected=-n;selected<=n;selected++){
                Set<Integer> shown=new HashSet<>();
                int min=first(selected,n);
                for(int i=min;i<min+slots(n);i++){
                    if(opacity(i-selected,n)>0)assertTrue(shown.add(wrap(i,n)));
                }
                assertEquals(Math.min(n,VISIBLE),shown.size());
                assertTrue(shown.contains(wrap(selected,n)));
            }
        }
    }

    @Test public void foregroundStaysCenteredWithDiminishingSymmetricNeighbors(){
        assertEquals(480f,x(0),.01f);
        assertEquals(1f,scale(0),.001f);
        for(int i=1;i<=3;i++){
            assertEquals(960f,x(i)+x(-i),.01f);
            assertEquals(y(-i),y(i),.01f);
            assertTrue(y(i)<y(i-1));
            assertTrue(scale(i)<scale(i-1));
            assertTrue(opacity(i,9)<opacity(i-1,9));
            assertTrue(x(i)-x(i-1)>FACE*(scale(i)+scale(i-1))*.5f);
        }
    }

    @Test public void clearCenterAndProgressivelyGrayerSides(){
        assertEquals(0,shade(0));
        assertEquals(SHADES,shade(3));
        assertEquals(SHADES,shade(4));
        for(int i=1;i<=SHADES;i++){
            float d=i*3f/SHADES;
            assertEquals(i,shade(d));
            assertEquals(shade(d),shade(-d));
        }
    }

    @Test public void gentleDepthWithinTheSafeArea(){
        assertTrue(y(0)-y(1)<=5f);
        assertTrue(y(0)-y(3)<=23f);
        assertTrue(scale(1)>.85f);
        assertTrue(scale(3)>.66f);
        assertTrue(opacity(3,9)>.73f);
        assertTrue(x(-3)-FACE*scale(-3)*.5f>=48f);
    }

    @Test public void wrapsInBothDirectionsAndRecyclesOffstage(){
        assertEquals(8,wrap(-1,9));
        assertEquals(0,wrap(9,9));
        assertEquals(0f,opacity(3.5f,9),.0001f);
        assertEquals(0f,opacity(-3.5f,9),.0001f);
        assertEquals(0f,opacity(-1.5f,4),.0001f);
        assertEquals(0f,opacity(2.5f,4),.0001f);
        assertEquals(9,slots(10000));
    }
}
