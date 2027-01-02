from django.db import models


# schema.sql makes the tables, so Django does not manage them.
class User(models.Model):
    id = models.CharField(primary_key=True, max_length=20)
    name = models.CharField(max_length=80)
    coins = models.IntegerField()

    class Meta:
        db_table = 'users'
        managed = False


class Product(models.Model):
    id = models.IntegerField(primary_key=True)
    name = models.CharField(max_length=80)
    price = models.IntegerField()
    stock = models.IntegerField()

    class Meta:
        db_table = 'products'
        managed = False
