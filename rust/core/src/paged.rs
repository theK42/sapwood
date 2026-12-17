//! A list in pages of 1,024, shared between versions until one writes: then it copies the page,
//! and the list of them.

use std::sync::Arc;

const PAGE: usize = 1024;

type Pages<T> = Arc<Vec<Arc<Vec<T>>>>;

#[derive(Clone)]
pub struct Paged<T> {
    /// All full but the last.
    pages: Pages<T>,
    len: usize,
}
impl<T> Default for Paged<T> {
    fn default() -> Self {
        Paged { pages: Default::default(), len: 0 }
    }
}

impl<T: Clone + Default> Paged<T> {
    /// This many of the default value.
    pub fn of(len: usize) -> Paged<T> {
        let mut p = Paged::default();
        p.grow(len);
        p
    }
    pub fn len(&self) -> usize {
        self.len
    }
    /// Whether two versions share everything.
    pub fn shared(&self, o: &Paged<T>) -> bool {
        self.len == o.len && Arc::ptr_eq(&self.pages, &o.pages)
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    #[inline]
    pub fn get(&self, i: usize) -> Option<&T> {
        self.pages.get(i / PAGE)?.get(i % PAGE)
    }
    /// At least this long, with default values at the end.
    pub fn grow(&mut self, len: usize) {
        if len <= self.len {
            return;
        }
        let pages = Arc::make_mut(&mut self.pages);
        while pages.len() * PAGE < len {
            pages.push(Arc::new(Vec::new()));
        }
        for (i, p) in pages.iter_mut().enumerate().skip(self.len / PAGE) {
            Arc::make_mut(p).resize((len - i * PAGE).min(PAGE), T::default());
        }
        self.len = len;
    }
    /// One to write, which is there.
    pub fn at_mut(&mut self, i: usize) -> &mut T {
        &mut Arc::make_mut(&mut Arc::make_mut(&mut self.pages)[i / PAGE])[i % PAGE]
    }
    pub fn push(&mut self, v: T) {
        self.grow(self.len + 1);
        *self.at_mut(self.len - 1) = v;
    }
    pub fn iter(&self) -> impl Iterator<Item = &T> {
        self.pages.iter().flat_map(|p| p.iter())
    }
    /// In pages, each with the place of its first.
    pub fn pages(&self) -> impl Iterator<Item = (usize, &[T])> {
        self.pages.iter().enumerate().map(|(i, p)| (i * PAGE, &p[..]))
    }
}
impl<T: Clone + Default> std::ops::Index<usize> for Paged<T> {
    type Output = T;
    #[inline]
    fn index(&self, i: usize) -> &T {
        &self.pages[i / PAGE][i % PAGE]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_stay_as_they_were() {
        let mut a: Paged<usize> = Paged::default();
        (0..3000).for_each(|i| a.push(i));
        let b = a.clone();
        *a.at_mut(1500) = 7;
        a.grow(5000);
        a.push(9);
        assert_eq!((b.len(), b[1500], b.get(3000)), (3000, 1500, None));
        assert_eq!((a.len(), a[1500], a[1499], a[4000], a[5000], a.get(5001)), (5001, 7, 1499, 0, 9, None));
        assert!(a.iter().count() == 5001 && Arc::ptr_eq(&a.pages[0], &b.pages[0]) && !Arc::ptr_eq(&a.pages[1], &b.pages[1]));
    }
}
